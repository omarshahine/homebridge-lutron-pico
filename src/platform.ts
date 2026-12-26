import type { API, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig } from 'homebridge'
import type {
  BridgeNetInfo,
  DeviceDefinition,
  OneDeviceStatus,
  Response,
} from 'lutron-leap'
import type TypedEmitter from 'typed-emitter'

import { EventEmitter } from 'node:events'
import process from 'node:process'

import { APIEvent } from 'homebridge'
import {
  BridgeFinder,
  LEAP_PORT,
  LeapClient,
  SmartBridge,
} from 'lutron-leap'

import { PicoRemote } from './PicoRemote.js'
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js'

interface PlatformEvents {
  [event: string]: (...args: any[]) => void
  unsolicited: (response: Response) => void
}

interface BridgeAuthEntry {
  bridgeid: string
  ca: string
  key: string
  cert: string
}

interface BridgeReconnect {
  timer?: ReturnType<typeof setTimeout>
  retryNotBefore: number
  retrySeconds: number
  subscriptionFailed: boolean
}

interface BridgeSubscription {
  callback?: (response: Response) => void
  ready: Promise<boolean>
  refused?: boolean
  retry?: ReturnType<typeof setTimeout>
}

export enum DeviceWireResultType {
  Success,
  Skipped,
  Error,
}

export type DeviceWireResult =
  | { kind: DeviceWireResultType.Success, activate: () => void }
  | { kind: DeviceWireResultType.Skipped, reason: string }
  | { kind: DeviceWireResultType.Error, reason: string }

// Delays in seconds after a /device/status/deviceheard event at which to
// re-fetch the bridge's /device inventory. The bridge emits deviceheard the
// instant it radios with a new Pico, but the Pico doesn't appear in /device
// until the user finishes naming and assigning it in the Lutron app — which
// can take seconds to minutes. Three staggered attempts over ~4 minutes
// cover fast and slow pairers without forcing a Homebridge restart.
const NEW_DEVICE_REFRESH_DELAYS_SECONDS = [30, 90, 240]

// Keep retrying failed bridge reconnections with a capped delay.
const BRIDGE_RETRY_MIN_SECONDS = 10
const BRIDGE_RETRY_MAX_SECONDS = 300
// The LEAP client normally times out unanswered requests after 5s, but a
// socket close can clear their timeouts without settling the promises.
const BRIDGE_SUBSCRIBE_TIMEOUT_MS = 10_000
const REFUSED_SUBSCRIPTION_RETRY_MS = 300_000
const TRANSIENT_CLIENT_STATUS_CODES = new Set([408, 409, 423, 425, 429])

// Backoff for failed inventory reads and incomplete Pico setup.
const DEVICE_WIRE_RETRY_DELAYS_SECONDS = [10, 30, 60, 120, 300, 300]

// Upper bound on one /device inventory fetch. A request issued while the bridge
// is mid-reboot or mid-reconfiguration can be left with no reply and no error.
// Without a deadline that scan stays in flight forever, the overlap guard
// silently drops every later retry, and the Picos stay dead until Homebridge is
// restarted by hand (seen at the cabin after the 2026-10-17 power cut).
const DEVICE_FETCH_TIMEOUT_MS = 30_000

const PICO_DEVICE_TYPES = new Set([
  'Pico2Button',
  'Pico2ButtonRaiseLower',
  'Pico3Button',
  'Pico3ButtonRaiseLower',
  'Pico4Button2Group',
  'Pico4ButtonScene',
  'Pico4ButtonZone',
  'PaddleSwitchPico',
])

export class LutronPicoPlatform
  extends (EventEmitter as new () => TypedEmitter<PlatformEvents>)
  implements DynamicPlatformPlugin {
  public readonly accessories: Map<string, PlatformAccessory> = new Map()
  private finder: BridgeFinder | null = null
  private secrets: Map<string, BridgeAuthEntry>
  private bridgeMgr: Map<string, SmartBridge> = new Map()
  // Bridges whose latest successful inventory scan completed all Pico setup.
  private wiredBridges: Set<string> = new Set()
  // Serial numbers requiring another setup attempt, scoped to their bridge.
  private pendingDevices = new Map<string, Set<string>>()
  private wireRetryTimers = new Map<string, { timer: ReturnType<typeof setTimeout>, nextIndex: number }>()
  // Bridges with a device scan in flight. processDevice awaits PicoRemote
  // initialization between checking the accessory cache and registering, so two
  // overlapping scans would each see a new Pico as unregistered and register it
  // twice under the same UUID.
  private wiringInFlight: Set<string> = new Set()

  // Bridges that asked for a scan while one was already running. Dropping
  // those requests lost the reconfiguration-triggered rescan after a power cut,
  // so the Picos never wired; instead, re-run once the current scan settles.
  private rescanRequested: Set<string> = new Set()
  // A full refresh can discover newly paired Picos outside the retry list.
  private fullScanRequested = new Set<string>()
  private disconnectedBridges = new Set<string>()
  private bridgeAddresses = new Map<string, BridgeNetInfo>()
  private reconnectingBridges = new Map<string, BridgeReconnect>()
  private subscriptions = new WeakMap<LeapClient, Map<string, BridgeSubscription>>()
  private refusedSubscriptions = new Set<string>()

  constructor(public readonly log: Logging, public readonly config: PlatformConfig, public readonly api: API) {
    super()

    log.info('LutronPico starting up...')

    process.on('warning', e => this.log.warn(`Got ${e.name} process warning: ${e.message}:\n${e.stack}`))

    this.secrets = this.secretsFromConfig(config)
    if (this.secrets.size === 0) {
      log.warn('No bridge auth configured. Retiring.')
      return
    }

    // Each pico subscribes to platform-level 'unsolicited'. Allow plenty of headroom.
    this.setMaxListeners(400 * this.secrets.size)

    api.on(APIEvent.DID_FINISH_LAUNCHING, () => {
      log.info('Finished launching; starting up automatic discovery')

      this.finder = new BridgeFinder()
      this.finder.on('discovered', (bridgeInfo) => {
        this.handleBridgeDiscovery(bridgeInfo).catch((error) => {
          log.error('Could not connect to discovered hub:', error)
        })
      })
      this.finder.on('failed', (error) => {
        log.error('Could not connect to discovered hub:', error)
      })
      this.finder.beginSearching()
    })

    log.info('LutronPico plugin finished early initialization')
  }

  private secretsFromConfig(config: PlatformConfig): Map<string, BridgeAuthEntry> {
    const out = new Map<string, BridgeAuthEntry>()
    for (const entry of (config.secrets as Array<BridgeAuthEntry> | undefined) ?? []) {
      out.set(entry.bridgeid.toLowerCase(), {
        ca: entry.ca,
        key: entry.key,
        cert: entry.cert,
        bridgeid: entry.bridgeid,
      })
    }
    return out
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.accessories.set(accessory.UUID, accessory)
  }

  // ----- private bridge / device handling -----

  private async handleBridgeDiscovery(bridgeInfo: BridgeNetInfo) {
    const bridgeID = bridgeInfo.bridgeid.toLowerCase()
    if (!this.secrets.has(bridgeID)) {
      this.log.info('No credentials for bridge', bridgeInfo.bridgeid)
      return
    }

    this.bridgeAddresses.set(bridgeID, bridgeInfo)
    const knownBridge = this.bridgeMgr.get(bridgeID)
    if (knownBridge) {
      const reconnect = this.reconnectingBridges.get(bridgeID)
      if (reconnect) {
        if (reconnect.timer) {
          const wait = Math.max(0, reconnect.retryNotBefore - Date.now())
          if (wait === 0) {
            await this.reconnectBridge(knownBridge, reconnect)
          } else {
            this.armReconnectTimer(knownBridge, reconnect, wait)
          }
        } else {
          this.log.info('Bridge', bridgeInfo.bridgeid, 'reconfiguration in progress; skipping.')
        }
        return
      }
      this.log.info('Bridge', bridgeInfo.bridgeid, 'already known; reusing connection.')
      await this.reconnectBridge(knownBridge, this.beginReconnect(bridgeID))
      return
    }

    const client = this.createBridgeClient(bridgeInfo)
    const bridge = new SmartBridge(bridgeID, client)
    bridge.setMaxListeners(400)
    this.bridgeMgr.set(bridge.bridgeID, bridge)
    bridge.on('unsolicited', this.handleUnsolicitedMessage.bind(this))
    // The bridge only pushes /device/status/deviceheard updates to clients
    // that explicitly subscribe. Without this call, the bridge stays silent
    // when a new Pico is paired and the inventory refresh below only runs
    // once on startup — so new Picos require a Homebridge restart to appear.
    // Re-subscribe on every reconnect because the LEAP client clears its
    // subscription state when the socket closes.
    this.subscribeToDeviceHeard(bridge)
    bridge.on('disconnected', () => {
      // Clear subscription state before the Pico disconnect handlers run.
      this.clearBridgeSubscriptions(bridge.client)
      // lutron-leap also emits this event while swapping clients on mDNS rediscovery.
      if (!bridge.bridgeReconfigInProgress) {
        this.disconnectedBridges.add(bridgeID)
      }
      this.subscribeToDeviceHeard(bridge)
    })
    this.processAllDevices(bridge)
  }

  private createBridgeClient(bridgeInfo: BridgeNetInfo): LeapClient {
    const { ca, key, cert } = this.secrets.get(bridgeInfo.bridgeid.toLowerCase())!
    return new LeapClient(bridgeInfo.ipAddr, LEAP_PORT, ca, key, cert)
  }

  private beginReconnect(bridgeID: string): BridgeReconnect {
    const reconnect = { retrySeconds: BRIDGE_RETRY_MIN_SECONDS, retryNotBefore: 0, subscriptionFailed: false }
    this.reconnectingBridges.set(bridgeID, reconnect)
    return reconnect
  }

  private armReconnectTimer(bridge: SmartBridge, reconnect: BridgeReconnect, delay: number): void {
    clearTimeout(reconnect.timer)
    reconnect.timer = setTimeout(() => {
      this.reconnectBridge(bridge, reconnect).catch((error) => {
        this.log.error('Could not reconnect to discovered hub:', error)
      })
    }, delay)
    reconnect.timer.unref?.()
  }

  private scheduleReconnect(bridge: SmartBridge, reconnect: BridgeReconnect, error: unknown): void {
    const { bridgeID } = bridge
    const { retrySeconds } = reconnect
    this.disconnectedBridges.add(bridgeID)
    this.log.warn('Bridge', this.bridgeAddresses.get(bridgeID)!.bridgeid, `reconfiguration failed; retrying in ${retrySeconds}s:`, error)
    // A rediscovery can shorten a long backoff, but every failed attempt
    // still gets at least the minimum delay.
    reconnect.retryNotBefore = Date.now() + BRIDGE_RETRY_MIN_SECONDS * 1000
    reconnect.retrySeconds = Math.min(retrySeconds * 2, BRIDGE_RETRY_MAX_SECONDS)
    this.armReconnectTimer(bridge, reconnect, retrySeconds * 1000)
  }

  private async reconnectBridge(bridge: SmartBridge, reconnect: BridgeReconnect): Promise<void> {
    const { bridgeID } = bridge
    const bridgeInfo = this.bridgeAddresses.get(bridgeID)!
    clearTimeout(reconnect.timer)
    reconnect.timer = undefined
    reconnect.subscriptionFailed = false
    this.log.info('Bridge', bridgeInfo.bridgeid, 'entering reconfiguration')
    try {
      const client = this.createBridgeClient(bridgeInfo)
      // lutron-leap drops its ping timer handle during reconfiguration.
      // Close first to clear that timer. Reconfiguration drains the old client.
      this.clearBridgeSubscriptions(bridge.client)
      bridge.close()
      await bridge.reconfigureBridge(client)

      // The disconnect listeners start subscription requests synchronously.
      // A connected socket only counts as recovered once those requests succeed.
      const subscriptions = this.subscriptions.get(client)
      const results = await Promise.all(Array.from(subscriptions?.values() ?? [], sub => sub.ready))
      if (reconnect.subscriptionFailed || results.includes(false)) {
        throw new Error('Could not restore bridge subscriptions')
      }
    } catch (error) {
      // lutron-leap only clears this flag and emits disconnected on success.
      bridge.bridgeReconfigInProgress = false
      this.scheduleReconnect(bridge, reconnect, error)
      return
    }

    this.reconnectingBridges.delete(bridgeID)
    this.log.info('Bridge', bridgeInfo.bridgeid, 'exit reconfiguration')

    // Wired Picos re-subscribe through their existing disconnect handlers.
    // Routine mDNS reconfiguration must leave partial setup on its timed backoff.
    if (this.pendingDevices.has(bridgeID)) {
      this.resumeExhaustedSetup(bridge)
    } else if (!this.wiredBridges.has(bridgeID)) {
      this.log.info('Bridge', bridgeInfo.bridgeid, 'has incomplete Pico setup; retrying device setup')
      this.processAllDevices(bridge, undefined, true)
    }
  }

  private processAllDevices(bridge: SmartBridge, retryIndex?: number, failedOnly = false) {
    const { bridgeID } = bridge
    if (!failedOnly) {
      this.fullScanRequested.add(bridgeID)
    }
    if (this.wiringInFlight.has(bridgeID)) {
      this.log.debug(`Device setup already running for bridge ${bridgeID}; will rescan when it finishes.`)
      this.rescanRequested.add(bridgeID)
      return
    }

    const attempt = retryIndex ?? this.wireRetryTimers.get(bridgeID)?.nextIndex ?? 0
    this.cancelDeviceWireRetry(bridgeID)
    this.wiringInFlight.add(bridgeID)
    const fullScan = this.fullScanRequested.delete(bridgeID)
    let inventoryFetched = false
    const client = bridge.client

    withTimeout(bridge.getDeviceInfo(), DEVICE_FETCH_TIMEOUT_MS, 'device inventory fetch').then(async (devices: DeviceDefinition[]) => {
      // lutron-leap resolves a failed /device read as an empty list. A live
      // bridge always lists at least itself.
      if (devices.length === 0) {
        throw new Error('bridge returned an empty device inventory (still booting?)')
      }
      inventoryFetched = true
      if (fullScan && client === bridge.client) {
        const serials = new Set(devices.map(device => String(device.SerialNumber)))
        for (const accessory of this.accessories.values()) {
          if (accessory.context.bridgeID === bridgeID && !serials.has(String(accessory.context.device?.SerialNumber))) {
            PicoRemote.detach(accessory)
          }
        }
      }
      const pending = this.pendingDevices.get(bridgeID)
      const candidates = !fullScan && pending
        ? devices.filter(device => pending.has(device.SerialNumber))
        : devices
      const results = await Promise.allSettled(candidates.map(device => this.processDevice(bridge, device)))
      const failed = new Set<string>()
      for (const [index, result] of results.entries()) {
        if (result.status === 'fulfilled' && result.value !== undefined) {
          this.log.info(`Device setup finished: ${result.value}`)
        } else {
          failed.add(candidates[index].SerialNumber)
          if (result.status === 'rejected') {
            this.log.error(`Failed to process device: ${result.reason}`)
          }
        }
      }

      if (failed.size > 0) {
        this.pendingDevices.set(bridgeID, failed)
        this.wiredBridges.delete(bridgeID)
      } else {
        this.pendingDevices.delete(bridgeID)
        this.wiredBridges.add(bridgeID)
      }
    }).catch((error) => {
      this.log.warn('Failed to fetch device inventory; skipping this scan:', error)
    }).finally(() => {
      this.wiringInFlight.delete(bridgeID)
      const rescan = this.rescanRequested.delete(bridgeID)
      const fullRescan = rescan && this.fullScanRequested.has(bridgeID)
      if (fullScan && !inventoryFetched) {
        this.fullScanRequested.add(bridgeID)
      }

      const complete = this.wiredBridges.has(bridgeID)
      const retryNow = fullRescan || (rescan && !this.pendingDevices.has(bridgeID))
      if (!complete && retryNow && attempt < DEVICE_WIRE_RETRY_DELAYS_SECONDS.length) {
        this.processAllDevices(bridge, attempt + 1, true)
      } else if (fullRescan) {
        this.processAllDevices(bridge, 0, true)
      } else if (!complete) {
        this.scheduleDeviceWireRetry(bridge, attempt)
      }
    })
  }

  private scheduleDeviceWireRetry(bridge: SmartBridge, retryIndex: number): void {
    const pending = this.pendingDevices.get(bridge.bridgeID)
    const status = pending ? `${pending.size} Pico(s) still need setup` : 'No Picos wired'
    if (retryIndex >= DEVICE_WIRE_RETRY_DELAYS_SECONDS.length) {
      this.log.error(
        `${status} on bridge ${bridge.bridgeID} after ${DEVICE_WIRE_RETRY_DELAYS_SECONDS.length + 1} attempts. `
        + 'Check that the bridge is powered and reachable, then restart Homebridge.',
      )
      return
    }

    const seconds = DEVICE_WIRE_RETRY_DELAYS_SECONDS[retryIndex]
    this.log.info(
      `${status} on bridge ${bridge.bridgeID}; retrying device setup in ${seconds}s `
      + `(attempt ${retryIndex + 2} of ${DEVICE_WIRE_RETRY_DELAYS_SECONDS.length + 1}).`,
    )
    const nextIndex = retryIndex + 1
    const timer = setTimeout(() => this.processAllDevices(bridge, nextIndex, true), seconds * 1000)
    timer.unref?.()
    this.wireRetryTimers.set(bridge.bridgeID, { timer, nextIndex })
  }

  private cancelDeviceWireRetry(bridgeID: string): void {
    const retry = this.wireRetryTimers.get(bridgeID)
    if (retry) {
      clearTimeout(retry.timer)
      this.wireRetryTimers.delete(bridgeID)
    }
  }

  private resumeExhaustedSetup(bridge: SmartBridge): void {
    const { bridgeID } = bridge
    if (this.disconnectedBridges.delete(bridgeID)
      && this.pendingDevices.has(bridgeID)
      && !this.wireRetryTimers.has(bridgeID)
      && !this.wiringInFlight.has(bridgeID)) {
      this.log.info('Bridge', bridgeID, 'reconnected after a disconnect; retrying incomplete Pico setup')
      this.processAllDevices(bridge, 0, true)
    }
  }

  private clearBridgeSubscriptions(client: LeapClient): void {
    for (const subscription of this.subscriptions.get(client)?.values() ?? []) {
      clearTimeout(subscription.retry)
    }
    this.subscriptions.delete(client)
  }

  removeBridgeSubscription(bridge: SmartBridge, url: string): void {
    const subscription = this.subscriptions.get(bridge.client)?.get(url)
    if (subscription) {
      // LEAP has no unsubscribe API. Leave a successful registration in place
      // with no listener so it can be reused if the Pico returns on this socket.
      subscription.callback = undefined
      clearTimeout(subscription.retry)
    }
    this.refusedSubscriptions.delete(`${bridge.bridgeID}:${url}`)
  }

  subscribeToBridge(
    bridge: SmartBridge,
    url: string,
    callback: (response: Response) => void,
    onError: (error: unknown) => void,
    onSubscribed?: () => void,
  ): Promise<boolean> {
    const { client, bridgeID } = bridge
    let subscriptions = this.subscriptions.get(client)
    if (!subscriptions) {
      subscriptions = new Map()
      this.subscriptions.set(client, subscriptions)
    }
    const existing = subscriptions.get(url)
    if (existing && (existing.callback || !existing.refused)) {
      existing.callback = callback
      return existing.ready
    }

    const refusalKey = `${bridgeID}:${url}`
    const isCurrent = () => client === bridge.client && this.subscriptions.get(client)?.get(url) === subscription
    const subscription: BridgeSubscription = {
      callback,
      ready: withTimeout(client.subscribe(url, response => subscription.callback?.(response)), BRIDGE_SUBSCRIBE_TIMEOUT_MS, url)
        .then(({ response }) => {
          const status = response.Header.StatusCode
          if (status?.isSuccessful()) {
            if (isCurrent()) {
              this.refusedSubscriptions.delete(refusalKey)
              onSubscribed?.()
            }
            return true
          }
          const code = status?.code
          const error = new Error(`Bridge rejected subscription to ${url} (${code ?? 'no status'})`)
          if (code === undefined || code < 400 || code >= 500 || TRANSIENT_CLIENT_STATUS_CODES.has(code)) {
            throw error
          }

          // An explicit endpoint refusal does not mean the connection is down.
          // Recheck just this URL in case a booting bridge refused it temporarily.
          subscription.refused = true
          if (isCurrent() && subscription.callback) {
            if (!this.refusedSubscriptions.has(refusalKey)) {
              onError(error)
              this.refusedSubscriptions.add(refusalKey)
            }
            subscription.retry = setTimeout(() => {
              if (isCurrent() && subscription.callback) {
                subscriptions.delete(url)
                this.subscribeToBridge(bridge, url, subscription.callback, onError, onSubscribed)
              }
            }, REFUSED_SUBSCRIPTION_RETRY_MS)
            subscription.retry.unref?.()
          }
          return true
        })
        .catch((error) => {
          if (!isCurrent() || !subscription.callback) {
            return true
          }
          onError(error)
          const reconnect = this.reconnectingBridges.get(bridgeID)
          if (reconnect) {
            reconnect.subscriptionFailed = true
          } else {
            this.scheduleReconnect(bridge, this.beginReconnect(bridgeID), error)
          }
          return false
        }),
    }
    subscriptions.set(url, subscription)
    return subscription.ready
  }

  private subscribeToDeviceHeard(bridge: SmartBridge): void {
    this.subscribeToBridge(
      bridge,
      '/device/status/deviceheard',
      response => this.handleDeviceHeard(bridge, response),
      (error) => {
        this.log.warn(`Failed to subscribe to /device/status/deviceheard on bridge ${bridge.bridgeID}: ${error}`)
      },
      () => {
        this.log.debug(`Subscribed to /device/status/deviceheard on bridge ${bridge.bridgeID}`)
        if (!this.reconnectingBridges.has(bridge.bridgeID)) {
          this.resumeExhaustedSetup(bridge)
        }
      },
    )
  }

  private handleDeviceHeard(bridge: SmartBridge, response: Response): void {
    if (response.CommuniqueType !== 'UpdateResponse' || response.Header.Url !== '/device/status/deviceheard') {
      return
    }
    const heardDevice = (response.Body! as OneDeviceStatus).DeviceStatus.DeviceHeard
    this.log.info(
      `New ${heardDevice.DeviceType} s/n ${heardDevice.SerialNumber}. Scheduling inventory refreshes at ${NEW_DEVICE_REFRESH_DELAYS_SECONDS.join('s/')}s.`,
    )
    for (const seconds of NEW_DEVICE_REFRESH_DELAYS_SECONDS) {
      setTimeout(() => this.processAllDevices(bridge), seconds * 1000)
    }
  }

  private async processDevice(bridge: SmartBridge, d: DeviceDefinition): Promise<string | undefined> {
    const fullName = d.FullyQualifiedName.join(' ')

    if (!PICO_DEVICE_TYPES.has(d.DeviceType)) {
      this.log.debug(`Ignoring non-Pico device: ${fullName} (${d.DeviceType})`)
      return `Ignored non-Pico: ${fullName}`
    }

    const uuid = this.api.hap.uuid.generate(d.SerialNumber.toString())
    let accessory = this.accessories.get(uuid)
    let isFromCache = true

    if (accessory === undefined) {
      isFromCache = false
      accessory = new this.api.platformAccessory(fullName, uuid)
      this.log.debug(`Pico ${fullName} not in accessory cache`)
    }

    accessory.context.device = d
    accessory.context.bridgeID = bridge.bridgeID
    accessory.displayName = fullName

    const remote = new PicoRemote(this, accessory, bridge)
    const result = await remote.initialize()

    switch (result.kind) {
      case DeviceWireResultType.Error: {
        if (isFromCache) {
          this.log.warn(`Could not refresh ${fullName}; leaving cached accessory: ${result.reason}`)
          return undefined
        }
        throw new Error(`Failed to wire ${fullName}: ${result.reason}`)
      }
      case DeviceWireResultType.Skipped: {
        if (isFromCache) {
          this.log.info(`Removing previously-registered Pico that no longer qualifies: ${fullName} (${result.reason})`)
          this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory])
          this.accessories.delete(accessory.UUID)
        }
        return `Skipped Pico ${fullName}: ${result.reason}`
      }
      case DeviceWireResultType.Success: {
        if (!isFromCache) {
          this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory])
          this.accessories.set(accessory.UUID, accessory)
        }
        result.activate()
        return isFromCache ? `Restoring Pico from cache: ${fullName}` : `Adding new Pico: ${fullName}`
      }
    }
  }

  private handleUnsolicitedMessage(_bridgeID: string, response: Response) {
    // deviceheard responses are routed via the per-subscription callback
    // (subscribeToDeviceHeard -> handleDeviceHeard) because the LEAP client
    // tags subscription responses and only emits untagged messages here.
    this.emit('unsolicited', response)
  }
}

export function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms / 1000}s`)), ms)
    timer.unref?.()
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}
