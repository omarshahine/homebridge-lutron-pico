import type { API, Logging, PlatformConfig } from 'homebridge'

import { EventEmitter } from 'node:events'
import process from 'node:process'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const getDeviceInfo = vi.fn()
const reconfigureBridge = vi.fn().mockResolvedValue(undefined)
const subscribe = vi.fn().mockResolvedValue(undefined)
const getButtonGroupsFromDevice = vi.fn()
const subscribeToButton = vi.fn()
const subscriptionReply = (code: number) => ({
  response: { Header: { StatusCode: { code, isSuccessful: () => code >= 200 && code < 300 } } },
})

const connect = vi.fn().mockResolvedValue(undefined)

class FakeLeapClient extends EventEmitter {
  constructor(public host: string) {
    super()
  }

  connect() {
    return connect()
  }
  request = vi.fn().mockResolvedValue({})
  close = vi.fn()
  drain = vi.fn(() => this.removeAllListeners())

  subscribe = async (url: string, callback: (response: unknown) => void) => {
    const reply = url === '/device/status/deviceheard'
      ? await subscribe(url, callback)
      : await subscribeToButton({ href: url.replace('/status/event', '') }, callback)
    return reply ?? subscriptionReply(200)
  }
}

class FakeSmartBridge extends EventEmitter {
  public bridgeReconfigInProgress = false
  constructor(public bridgeID: string, public client: FakeLeapClient) {
    super()
  }

  close = vi.fn()
  getDeviceInfo = getDeviceInfo
  getButtonGroupsFromDevice = getButtonGroupsFromDevice
  getButtonsFromGroup = async (group: { href: string }) => [{ href: `${group.href}/button/1`, ButtonNumber: 0, Name: 'On' }]

  subscribeToButton(button: { href: string }, callback: (response: unknown) => void) {
    void this.client.subscribe(`${button.href}/status/event`, callback)
  }

  async reconfigureBridge(client: FakeLeapClient) {
    this.bridgeReconfigInProgress = true
    this.client = client
    await reconfigureBridge()
    this.emit('disconnected')
    this.bridgeReconfigInProgress = false
  }
}

const smartBridge = vi.fn(function (bridgeID: string, client: FakeLeapClient) {
  return new FakeSmartBridge(bridgeID, client)
})

vi.mock('lutron-leap', () => ({
  BridgeFinder: class extends EventEmitter {
    beginSearching = vi.fn()
  },
  ExceptionDetail: class {},
  LEAP_PORT: 8081,
  LeapClient: FakeLeapClient,
  SmartBridge: smartBridge,
}))

const { LutronPicoPlatform } = await import('./platform.js')

const BRIDGE_ID = 'test-bridge'

class FakeAccessory {
  context = {}
  private service = {
    setCharacteristic: () => this.service,
    addLinkedService: vi.fn(),
    getCharacteristic: () => ({ setProps: vi.fn(), updateValue: this.updateValue }),
  }

  updateValue = vi.fn()
  getService = () => this.service
  addService = () => this.service
  getServiceById = () => this.service

  constructor(public displayName: string, public UUID: string) {}
}

function makePlatform() {
  const log = {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  } as unknown as Logging

  const config = {
    platform: 'LutronPico',
    secrets: [{ bridgeid: BRIDGE_ID, ca: 'ca', cert: 'cert', key: 'key' }],
  } as unknown as PlatformConfig

  const api = {
    hap: {
      uuid: { generate: (s: string) => s },
      Service: {},
      Characteristic: {
        ServiceLabelNamespace: { ARABIC_NUMERALS: 1 },
        ProgrammableSwitchEvent: { SINGLE_PRESS: 0 },
      },
    },
    on: vi.fn(),
    platformAccessory: FakeAccessory,
    registerPlatformAccessories: vi.fn(),
    unregisterPlatformAccessories: vi.fn(),
  } as unknown as API

  const platform = new LutronPicoPlatform(log, config, api) as any
  const handler = process.listeners('warning').at(-1)!
  process.removeListener('warning', handler)
  return platform
}

const bridgeInfo = { bridgeid: BRIDGE_ID, ipAddr: '192.0.2.10' } as any

// A healthy bridge always lists at least itself, so a real inventory is never empty.
const INVENTORY = [{ DeviceType: 'SmartBridge', FullyQualifiedName: ['Smart Bridge'] }]

describe('bridge rediscovery', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    reconfigureBridge.mockResolvedValue(undefined)
    subscribe.mockResolvedValue(undefined)
  })

  // Regression: a bridge that is still booting (site-wide power cut, Homebridge
  // up before the Caseta bridge) rejects the first inventory fetch. Before the
  // fix, rediscovery only re-pointed the socket and never re-wired accessories,
  // so every Pico stayed dead until Homebridge was restarted by hand.
  it('re-runs device setup when the first inventory fetch failed', async () => {
    getDeviceInfo
      .mockRejectedValueOnce(new Error('connect ECONNREFUSED 192.0.2.10:8081'))
      .mockResolvedValue(INVENTORY)

    const platform = makePlatform()

    await platform.handleBridgeDiscovery(bridgeInfo)
    await vi.waitFor(() => expect(getDeviceInfo).toHaveBeenCalledTimes(1))

    await platform.handleBridgeDiscovery(bridgeInfo)
    await vi.waitFor(() => expect(getDeviceInfo).toHaveBeenCalledTimes(2))
  })

  // Recovery must not depend on the bridge re-announcing itself over mDNS.
  it('retries device setup on a timer after the inventory fetch fails', async () => {
    vi.useFakeTimers()
    try {
      getDeviceInfo
        .mockRejectedValueOnce(new Error('connect ECONNREFUSED 192.0.2.10:8081'))
        .mockResolvedValue(INVENTORY)

      const platform = makePlatform()

      await platform.handleBridgeDiscovery(bridgeInfo)
      await vi.waitFor(() => expect(getDeviceInfo).toHaveBeenCalledTimes(1))

      await vi.advanceTimersByTimeAsync(10_000)
      expect(getDeviceInfo).toHaveBeenCalledTimes(2)

      // Wired now, so the chain stops instead of retrying forever.
      await vi.advanceTimersByTimeAsync(600_000)
      expect(getDeviceInfo).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  // mDNS re-announces every 12-18s in the field, which is well inside the time
  // it takes to wire a full inventory. processDevice awaits PicoRemote setup
  // between checking the accessory cache and registering, so two overlapping
  // scans would each treat a new Pico as unregistered and register it twice.
  it('does not start an overlapping scan while device setup is still running', async () => {
    let releaseInventory: (devices: unknown[]) => void = () => {}
    getDeviceInfo.mockReturnValueOnce(new Promise((resolve) => {
      releaseInventory = resolve
    }))

    const platform = makePlatform()

    await platform.handleBridgeDiscovery(bridgeInfo)
    await vi.waitFor(() => expect(getDeviceInfo).toHaveBeenCalledTimes(1))

    // Rediscovery lands while the first inventory fetch is still outstanding.
    await platform.handleBridgeDiscovery(bridgeInfo)
    expect(getDeviceInfo).toHaveBeenCalledTimes(1)

    releaseInventory(INVENTORY)
    await vi.waitFor(() => expect(reconfigureBridge).toHaveBeenCalledTimes(1))
    expect(getDeviceInfo).toHaveBeenCalledTimes(1)
  })

  // Regression: a booting bridge can refuse /device, and lutron-leap swallows
  // that and resolves an empty list instead of rejecting. Counting that as
  // wired left every Pico unsubscribed for two weeks at the cabin, because
  // neither the retry timer nor rediscovery re-run setup on a wired bridge.
  it('treats an empty inventory as a failed fetch and retries', async () => {
    vi.useFakeTimers()
    try {
      getDeviceInfo
        .mockResolvedValueOnce([])
        .mockResolvedValue(INVENTORY)

      const platform = makePlatform()

      await platform.handleBridgeDiscovery(bridgeInfo)
      await vi.waitFor(() => expect(getDeviceInfo).toHaveBeenCalledTimes(1))
      expect(platform.wiredBridges.has(BRIDGE_ID)).toBe(false)

      await vi.advanceTimersByTimeAsync(10_000)
      expect(getDeviceInfo).toHaveBeenCalledTimes(2)
      expect(platform.wiredBridges.has(BRIDGE_ID)).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  // Regression: after the 2026-10-17 power cut a fetch issued during
  // reconfiguration never settled, so the overlap guard dropped every retry and
  // the Picos stayed dead until a manual restart. A hung fetch must time out
  // into the normal retry chain.
  it('times out a hung inventory fetch and retries', async () => {
    vi.useFakeTimers()
    try {
      getDeviceInfo
        .mockReturnValueOnce(new Promise(() => {}))
        .mockResolvedValue(INVENTORY)

      const platform = makePlatform()

      await platform.handleBridgeDiscovery(bridgeInfo)
      await vi.waitFor(() => expect(getDeviceInfo).toHaveBeenCalledTimes(1))

      // Overlap guard still holds while the first fetch is outstanding.
      await platform.handleBridgeDiscovery(bridgeInfo)
      expect(getDeviceInfo).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(30_000 + 10_000)
      expect(getDeviceInfo).toHaveBeenCalledTimes(2)
      expect(platform.wiredBridges.has(BRIDGE_ID)).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('retries a timed-out fetch on the backoff timer', async () => {
    vi.useFakeTimers()
    try {
      getDeviceInfo
        .mockReturnValueOnce(new Promise(() => {}))
        .mockResolvedValue(INVENTORY)

      const platform = makePlatform()

      await platform.handleBridgeDiscovery(bridgeInfo)
      await vi.waitFor(() => expect(getDeviceInfo).toHaveBeenCalledTimes(1))

      // Timeout fires at 30s; with nothing queued, the next try waits for the timer.
      await vi.advanceTimersByTimeAsync(30_000)
      expect(getDeviceInfo).toHaveBeenCalledTimes(1)
      expect(platform.wiredBridges.has(BRIDGE_ID)).toBe(false)

      await vi.advanceTimersByTimeAsync(10_000)
      expect(getDeviceInfo).toHaveBeenCalledTimes(2)
      expect(platform.wiredBridges.has(BRIDGE_ID)).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('advances the backoff when a queued rescan replaces a retry', async () => {
    vi.useFakeTimers()
    try {
      getDeviceInfo.mockReturnValue(new Promise(() => {}))

      const platform = makePlatform()

      await platform.handleBridgeDiscovery(bridgeInfo)
      await vi.waitFor(() => expect(getDeviceInfo).toHaveBeenCalledTimes(1))
      await platform.handleBridgeDiscovery(bridgeInfo)

      // First scan times out; the queued rescan starts at once (attempt 2).
      await vi.advanceTimersByTimeAsync(30_000)
      expect(getDeviceInfo).toHaveBeenCalledTimes(2)

      // That one times out at 60s and must wait the attempt-2 delay (30s),
      // not restart the 10s delay.
      await vi.advanceTimersByTimeAsync(30_000 + 10_000)
      expect(getDeviceInfo).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(20_000)
      expect(getDeviceInfo).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not re-run device setup when the bridge is already wired', async () => {
    getDeviceInfo.mockResolvedValue(INVENTORY)

    const platform = makePlatform()

    await platform.handleBridgeDiscovery(bridgeInfo)
    await vi.waitFor(() => expect(getDeviceInfo).toHaveBeenCalledTimes(1))

    await platform.handleBridgeDiscovery(bridgeInfo)
    await vi.waitFor(() => expect(reconfigureBridge).toHaveBeenCalledTimes(1))
    expect(getDeviceInfo).toHaveBeenCalledTimes(1)
  })
})


const pico = (serial: string) => ({
  SerialNumber: serial,
  FullyQualifiedName: [`Test Pico ${serial}`],
  DeviceType: 'Pico2Button',
})

const healthy = pico('1')
const cached = pico('2')
const added = pico('3')
const mixedInventory = [...INVENTORY, healthy, cached, added]

function buttonGroup(device: { SerialNumber: string }) {
  return [{ href: `/buttongroup/${device.SerialNumber}` }]
}

async function startMixedSetup(failures: number) {
  getDeviceInfo.mockResolvedValue(mixedInventory)
  getButtonGroupsFromDevice.mockImplementation(async (device) => {
    if (device !== healthy && failures-- > 0) {
      throw new Error('temporary device read failure')
    }
    return buttonGroup(device)
  })
  const platform = makePlatform()
  const cachedAccessory = new FakeAccessory('Cached Pico', cached.SerialNumber)
  platform.configureAccessory(cachedAccessory)
  await platform.handleBridgeDiscovery(bridgeInfo)
  await vi.advanceTimersByTimeAsync(0)
  return { platform, cachedAccessory }
}

async function useRealSmartBridgeOnce() {
  const { SmartBridge } = await vi.importActual<typeof import('lutron-leap')>('lutron-leap')
  smartBridge.mockImplementationOnce(function (bridgeID, client) {
    const fake = new FakeSmartBridge(bridgeID, client)
    const bridge = new SmartBridge(bridgeID, client as any)
    bridge.getDeviceInfo = fake.getDeviceInfo
    bridge.getButtonGroupsFromDevice = fake.getButtonGroupsFromDevice
    bridge.getButtonsFromGroup = fake.getButtonsFromGroup as any
    return bridge as any
  })
}

describe('partial Pico setup', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.useFakeTimers()
  })
  afterEach(() => vi.useRealTimers())

  it('survives real LEAP reconnect exhaustion and restores each subscription once', async () => {
    await useRealSmartBridgeOnce()
    const picos = [healthy, added]
    getDeviceInfo.mockResolvedValue([...INVENTORY, ...picos])
    getButtonGroupsFromDevice.mockImplementation(async device => buttonGroup(device))
    const platform = makePlatform()
    platform.api.on.mock.calls[0][1]()
    platform.finder.emit('discovered', bridgeInfo)
    await vi.advanceTimersByTimeAsync(0)
    const bridge = platform.bridgeMgr.get(BRIDGE_ID)
    const initialClient = bridge.client
    expect(vi.getTimerCount()).toBe(1)

    // async-retry otherwise adds random jitter to each retry delay.
    const jitter = vi.spyOn(Math, 'random').mockReturnValue(0)
    connect.mockRejectedValue(new Error('connect ECONNREFUSED'))
    try {
      platform.finder.emit('discovered', bridgeInfo)
      await vi.advanceTimersByTimeAsync(20_000)
      expect(connect).toHaveBeenCalledTimes(21)
      expect(bridge.bridgeReconfigInProgress).toBe(false)
      expect(platform.log.warn).toHaveBeenCalledWith('Bridge', BRIDGE_ID, 'reconfiguration failed; retrying in 10s:', expect.any(Error))
      expect(vi.getTimerCount()).toBe(1)
      expect(subscribeToButton).toHaveBeenCalledTimes(picos.length)
      expect(subscribe).toHaveBeenCalledTimes(1)

      const newAddress = '192.0.2.20'
      platform.finder.emit('discovered', { ...bridgeInfo, ipAddr: newAddress })
      await vi.advanceTimersByTimeAsync(9_999)
      expect(connect).toHaveBeenCalledTimes(21)

      connect.mockResolvedValue(undefined)
      await vi.advanceTimersByTimeAsync(1)
      expect(connect).toHaveBeenCalledTimes(22)
      expect(bridge.client).not.toBe(initialClient)
      expect(bridge.client.host).toBe(newAddress)
      expect(vi.getTimerCount()).toBe(1)
      expect(subscribe).toHaveBeenCalledTimes(2)
      expect(subscribe).toHaveBeenLastCalledWith('/device/status/deviceheard', expect.any(Function))
      const restored = subscribeToButton.mock.calls.slice(picos.length)
      expect(restored.map(([button]) => button.href)).toEqual(picos.map(device => `/buttongroup/${device.SerialNumber}/button/1`))
      for (const [button, onEvent] of restored) {
        onEvent({ Body: { ButtonStatus: { Button: button, ButtonEvent: { EventType: 'Press' } } } })
      }
      for (const device of picos) {
        expect(platform.accessories.get(device.SerialNumber).updateValue).toHaveBeenCalledTimes(1)
      }

      // A deviceheard update received on the new connection still queues a scan.
      subscribe.mock.lastCall![1]({
        CommuniqueType: 'UpdateResponse',
        Header: { Url: '/device/status/deviceheard' },
        Body: { DeviceStatus: { DeviceHeard: { DeviceType: 'Pico2Button', SerialNumber: '4' } } },
      })
      await vi.advanceTimersByTimeAsync(30_000)
      expect(getDeviceInfo).toHaveBeenCalledTimes(2)
      expect(subscribeToButton).toHaveBeenCalledTimes(picos.length * 2)
    } finally {
      bridge.close()
      jitter.mockRestore()
      connect.mockResolvedValue(undefined)
    }
  })

  it('closes a stalled connection and recovers without accepting a late result', async () => {
    await useRealSmartBridgeOnce()
    getDeviceInfo.mockResolvedValue([...INVENTORY, healthy])
    getButtonGroupsFromDevice.mockImplementation(async device => buttonGroup(device))
    const platform = makePlatform()
    await platform.handleBridgeDiscovery(bridgeInfo)
    await vi.advanceTimersByTimeAsync(0)
    const bridge = platform.bridgeMgr.get(BRIDGE_ID)

    let finishStalled: () => void = () => {}
    connect
      .mockImplementationOnce(() => new Promise<void>((resolve) => { finishStalled = resolve }))
      .mockResolvedValue(undefined)
    try {
      const reconnect = platform.handleBridgeDiscovery(bridgeInfo)
      const client = bridge.client
      const destroy = vi.fn()
      client.socket = { destroy }
      await vi.advanceTimersByTimeAsync(4_999)
      expect(destroy).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(client.close).toHaveBeenCalledTimes(1)
      expect(destroy).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(2_000)
      await reconnect
      expect(connect).toHaveBeenCalledTimes(2)
      expect(subscribeToButton).toHaveBeenCalledTimes(2)

      finishStalled()
      await vi.advanceTimersByTimeAsync(0)
      expect(subscribeToButton).toHaveBeenCalledTimes(2)
      expect(vi.getTimerCount()).toBe(1)
    } finally {
      bridge.close()
    }
  })

  it('only delivers one button event when a Pico subscribes before reconfiguration finishes', async () => {
    const { platform } = await startMixedSetup(0)
    const bridge = platform.bridgeMgr.get(BRIDGE_ID)
    const paired = pico('4')
    getDeviceInfo.mockResolvedValue([...mixedInventory, paired])
    let finishReconnect: () => void = () => {}
    reconfigureBridge.mockImplementationOnce(() => new Promise<void>((resolve) => {
      finishReconnect = resolve
    }))
    const reconnect = platform.handleBridgeDiscovery(bridgeInfo)
    platform.processAllDevices(bridge)
    await vi.advanceTimersByTimeAsync(0)
    expect(platform.accessories.has(paired.SerialNumber)).toBe(true)

    finishReconnect()
    await reconnect
    const registrations = subscribeToButton.mock.calls.filter(([button]) => button.href === '/buttongroup/4/button/1')
    expect(registrations).toHaveLength(2)
    for (const [button, deliver] of registrations) {
      deliver({ Body: { ButtonStatus: { Button: button, ButtonEvent: { EventType: 'Press' } } } })
    }
    expect(platform.accessories.get(paired.SerialNumber).updateValue).toHaveBeenCalledTimes(1)
  })

  it('continues retrying at the delay cap after repeated reconnect failures', async () => {
    const { platform } = await startMixedSetup(0)
    const refusal = new Error('connect ECONNREFUSED')
    reconfigureBridge.mockRejectedValue(refusal)
    try {
      await platform.handleBridgeDiscovery(bridgeInfo)
      let attempts = 1
      for (const seconds of [10, 20, 40, 80, 160, 300, 300, 300]) {
        await vi.advanceTimersByTimeAsync(seconds * 1000 - 1)
        expect(reconfigureBridge).toHaveBeenCalledTimes(attempts)
        await vi.advanceTimersByTimeAsync(1)
        expect(reconfigureBridge).toHaveBeenCalledTimes(++attempts)
        expect(vi.getTimerCount()).toBe(1)
      }
      reconfigureBridge.mockResolvedValue(undefined)
      await vi.advanceTimersByTimeAsync(300_000)
      expect(reconfigureBridge).toHaveBeenCalledTimes(attempts + 1)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      reconfigureBridge.mockResolvedValue(undefined)
    }
  })

  it('resumes exhausted Pico setup after a failed reconfiguration recovers', async () => {
    const { platform } = await startMixedSetup(Infinity)
    await vi.advanceTimersByTimeAsync(900_000)
    expect(getDeviceInfo).toHaveBeenCalledTimes(7)

    reconfigureBridge.mockRejectedValueOnce(new Error('connect ECONNREFUSED'))
    await platform.handleBridgeDiscovery(bridgeInfo)
    getButtonGroupsFromDevice.mockImplementation(async device => buttonGroup(device))
    await vi.advanceTimersByTimeAsync(10_000)
    expect(getDeviceInfo).toHaveBeenCalledTimes(8)
    expect(platform.wiredBridges.has(BRIDGE_ID)).toBe(true)
    expect(subscribeToButton.mock.calls.map(([button]) => button.href)).toEqual([
      '/buttongroup/1/button/1',
      '/buttongroup/1/button/1',
      '/buttongroup/2/button/1',
      '/buttongroup/3/button/1',
    ])
  })

  it('keeps a pending Pico retry on schedule after a failed reconfiguration recovers', async () => {
    const { platform } = await startMixedSetup(4)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(getDeviceInfo).toHaveBeenCalledTimes(2)

    reconfigureBridge.mockRejectedValueOnce(new Error('connect ECONNREFUSED'))
    await platform.handleBridgeDiscovery(bridgeInfo)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(getDeviceInfo).toHaveBeenCalledTimes(2)
    expect(subscribe).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(19_999)
    expect(getDeviceInfo).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(getDeviceInfo).toHaveBeenCalledTimes(3)
    expect(platform.wiredBridges.has(BRIDGE_ID)).toBe(true)
    expect(subscribeToButton.mock.calls.map(([button]) => button.href)).toEqual([
      '/buttongroup/1/button/1',
      '/buttongroup/1/button/1',
      '/buttongroup/2/button/1',
      '/buttongroup/3/button/1',
    ])
  })

  it.each(['initial setup', 'transport disconnect', 'reconfiguration', 'deviceheard-only failure'] as const)(
    'recovers failed subscriptions after %s without another discovery',
    async (path) => {
      const refusal = new Error('connect ECONNREFUSED')
      const rejectSubscriptions = () => {
        if (path === 'reconfiguration') {
          // A live socket can accept the request but leave it unanswered.
          subscribeToButton.mockReturnValueOnce(new Promise(() => {}))
          subscribe.mockReturnValueOnce(new Promise(() => {}))
        } else {
          if (path !== 'deviceheard-only failure') {
            subscribeToButton.mockRejectedValueOnce(refusal)
          }
          subscribe.mockRejectedValueOnce(refusal)
        }
      }
      if (path === 'initial setup' || path === 'deviceheard-only failure') {
        rejectSubscriptions()
      }
      const { platform } = await startMixedSetup(0)
      const bridge = platform.bridgeMgr.get(BRIDGE_ID)
      if (path === 'transport disconnect') {
        rejectSubscriptions()
        bridge.emit('disconnected')
        await vi.advanceTimersByTimeAsync(0)
      } else if (path === 'reconfiguration') {
        rejectSubscriptions()
        const attempt = platform.handleBridgeDiscovery(bridgeInfo)
        await vi.advanceTimersByTimeAsync(10_000)
        await attempt
      }

      const attempts = path === 'reconfiguration' ? 1 : 0
      expect(reconfigureBridge).toHaveBeenCalledTimes(attempts)
      const buttonCalls = subscribeToButton.mock.calls.length
      const heardCalls = subscribe.mock.calls.length
      await vi.advanceTimersByTimeAsync(9_999)
      expect(reconfigureBridge).toHaveBeenCalledTimes(attempts)
      await vi.advanceTimersByTimeAsync(1)
      expect(reconfigureBridge).toHaveBeenCalledTimes(attempts + 1)
      expect(subscribe).toHaveBeenCalledTimes(heardCalls + 1)
      const restored = subscribeToButton.mock.calls.slice(buttonCalls)
      expect(restored.map(([button]) => button.href)).toEqual([
        '/buttongroup/1/button/1',
        '/buttongroup/2/button/1',
        '/buttongroup/3/button/1',
      ])
      for (const [button, deliver] of restored) {
        deliver({ Body: { ButtonStatus: { Button: button, ButtonEvent: { EventType: 'Press' } } } })
      }
      for (const device of [healthy, cached, added]) {
        expect(platform.accessories.get(device.SerialNumber).updateValue).toHaveBeenCalledTimes(1)
      }
      await vi.advanceTimersByTimeAsync(300_000)
      expect(reconfigureBridge).toHaveBeenCalledTimes(attempts + 1)
    },
  )

  it.each(['button', 'deviceheard'])('keeps the bridge connected when it repeatedly refuses a %s subscription', async (endpoint) => {
    const buttonHref = '/buttongroup/1/button/1'
    if (endpoint === 'button') {
      subscribeToButton.mockImplementation(button => button.href === buttonHref ? subscriptionReply(404) : undefined)
    } else {
      subscribe.mockReturnValue(subscriptionReply(404))
    }
    const { platform } = await startMixedSetup(0)
    await platform.handleBridgeDiscovery(bridgeInfo)
    await vi.advanceTimersByTimeAsync(600_000)
    expect(reconfigureBridge).toHaveBeenCalledTimes(1)

    const logs = endpoint === 'button' ? platform.log.error : platform.log.warn
    expect(logs.mock.calls.filter(([line]: string[]) => line.includes('(404)'))).toHaveLength(1)
    const live = '/buttongroup/3/button/1'
    const calls = subscribeToButton.mock.calls.filter(([button]) => button.href === live)
    expect(calls).toHaveLength(2)
    const [button, onEvent] = calls[1]
    onEvent({ Body: { ButtonStatus: { Button: button, ButtonEvent: { EventType: 'Press' } } } })
    expect(platform.accessories.get(added.SerialNumber).updateValue).toHaveBeenCalledTimes(1)
  })

  it.each([
    { code: 404, delay: 300_000, reconnects: 1 },
    { code: 503, delay: 10_000, reconnects: 2 },
  ])('recovers a temporary $code subscription response', async ({ code, delay, reconnects }) => {
    const { platform } = await startMixedSetup(0)
    subscribeToButton.mockReturnValueOnce(subscriptionReply(code))
    await platform.handleBridgeDiscovery(bridgeInfo)
    await vi.advanceTimersByTimeAsync(delay - 1)
    expect(reconfigureBridge).toHaveBeenCalledTimes(1)
    expect(subscribeToButton).toHaveBeenCalledTimes(6)

    await vi.advanceTimersByTimeAsync(1)
    expect(reconfigureBridge).toHaveBeenCalledTimes(reconnects)
    expect(subscribeToButton).toHaveBeenCalledTimes(code === 404 ? 7 : 9)
    const calls = subscribeToButton.mock.calls.filter(([button]) => button.href === '/buttongroup/1/button/1')
    const [button, onEvent] = calls.at(-1)!
    onEvent({ Body: { ButtonStatus: { Button: button, ButtonEvent: { EventType: 'Press' } } } })
    expect(platform.accessories.get(healthy.SerialNumber).updateValue).toHaveBeenCalledTimes(1)
  })

  it('leaves already wired Picos subscribed when a full scan returns a partial inventory', async () => {
    const { platform } = await startMixedSetup(0)
    const bridge = platform.bridgeMgr.get(BRIDGE_ID)
    getDeviceInfo.mockResolvedValue([...INVENTORY, healthy])
    platform.processAllDevices(bridge)
    await vi.advanceTimersByTimeAsync(0)
    expect(platform.api.unregisterPlatformAccessories).not.toHaveBeenCalled()
    expect(bridge.listenerCount('disconnected')).toBe(4)

    await platform.handleBridgeDiscovery(bridgeInfo)
    const registrations = subscribeToButton.mock.calls.filter(([button]) => button.href === '/buttongroup/3/button/1')
    expect(registrations).toHaveLength(2)
    const [button, deliver] = registrations[1]
    deliver({ Body: { ButtonStatus: { Button: button, ButtonEvent: { EventType: 'Press' } } } })
    expect(platform.accessories.get(added.SerialNumber).updateValue).toHaveBeenCalledTimes(1)
  })

  it('expedites rediscovery during long backoff without overlapping a reconnect', async () => {
    const { platform } = await startMixedSetup(0)
    const refusal = new Error('connect ECONNREFUSED')
    reconfigureBridge.mockRejectedValueOnce(refusal).mockRejectedValueOnce(refusal)
    await platform.handleBridgeDiscovery(bridgeInfo)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(reconfigureBridge).toHaveBeenCalledTimes(2)

    let finishReconnect: () => void = () => {}
    reconfigureBridge.mockImplementationOnce(() => new Promise<void>((resolve) => {
      finishReconnect = resolve
    }))
    await vi.advanceTimersByTimeAsync(12_000)
    expect(reconfigureBridge).toHaveBeenCalledTimes(2)
    const expedited = platform.handleBridgeDiscovery(bridgeInfo)
    await platform.handleBridgeDiscovery(bridgeInfo)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(reconfigureBridge).toHaveBeenCalledTimes(3)
    finishReconnect()
    await expedited
    expect(vi.getTimerCount()).toBe(0)
  })

  it('retries failed cached and new Picos without touching the working Pico', async () => {
    const { platform, cachedAccessory } = await startMixedSetup(2)
    expect(platform.wiredBridges.has(BRIDGE_ID)).toBe(false)
    expect(platform.accessories.get(cached.SerialNumber)).toBe(cachedAccessory)
    expect(platform.accessories.has(added.SerialNumber)).toBe(false)
    expect(platform.api.registerPlatformAccessories).toHaveBeenCalledTimes(1)
    expect(platform.api.unregisterPlatformAccessories).not.toHaveBeenCalled()

    const workingAccessory = platform.accessories.get(healthy.SerialNumber)
    const [button, onEvent] = subscribeToButton.mock.calls[0]
    onEvent({ Body: { ButtonStatus: { Button: button, ButtonEvent: { EventType: 'Press' } } } })
    expect(workingAccessory.updateValue).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(10_000)
    expect(platform.wiredBridges.has(BRIDGE_ID)).toBe(true)
    expect(getButtonGroupsFromDevice.mock.calls.map(([device]) => device)).toEqual([healthy, cached, added, cached, added])
    expect(platform.accessories.get(cached.SerialNumber)).toBe(cachedAccessory)
    expect(platform.api.registerPlatformAccessories).toHaveBeenCalledTimes(2)
    expect(subscribeToButton).toHaveBeenCalledTimes(3)
    expect(platform.listenerCount('unsolicited')).toBe(3)

    await vi.advanceTimersByTimeAsync(900_000)
    expect(getDeviceInfo).toHaveBeenCalledTimes(2)
  })

  it('stops retrying after seven attempts and keeps the working Pico subscribed', async () => {
    const { platform } = await startMixedSetup(Infinity)
    await vi.advanceTimersByTimeAsync(900_000)
    expect(getDeviceInfo).toHaveBeenCalledTimes(7)
    expect(getButtonGroupsFromDevice).toHaveBeenCalledTimes(15)
    expect(subscribeToButton).toHaveBeenCalledTimes(1)
    expect(platform.listenerCount('unsolicited')).toBe(1)
    expect(platform.log.error).toHaveBeenCalledWith(expect.stringContaining('2 Pico(s) still need setup on bridge test-bridge after 7 attempts'))

    await platform.handleBridgeDiscovery(bridgeInfo)
    await vi.advanceTimersByTimeAsync(900_000)
    expect(getDeviceInfo).toHaveBeenCalledTimes(7)
    expect(subscribeToButton).toHaveBeenCalledTimes(2)
  })

  it('keeps the pending retry on schedule and re-subscribes working Picos once on reconfiguration', async () => {
    const { platform } = await startMixedSetup(2)
    await platform.handleBridgeDiscovery(bridgeInfo)
    expect(getDeviceInfo).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(getDeviceInfo).toHaveBeenCalledTimes(2)
    expect(getButtonGroupsFromDevice.mock.calls.map(([device]) => device)).toEqual([healthy, cached, added, cached, added])
    expect(subscribeToButton.mock.calls.map(([button]) => button.href)).toEqual([
      '/buttongroup/1/button/1',
      '/buttongroup/1/button/1',
      '/buttongroup/2/button/1',
      '/buttongroup/3/button/1',
    ])
    expect(platform.bridgeMgr.get(BRIDGE_ID).listenerCount('disconnected')).toBe(4)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(getDeviceInfo).toHaveBeenCalledTimes(2)
  })
  it('preserves the timed retry budget when rediscovery happens every 15 seconds', async () => {
    const { platform } = await startMixedSetup(Infinity)
    for (let elapsed = 15; elapsed <= 180; elapsed += 15) {
      await vi.advanceTimersByTimeAsync(15_000)
      await platform.handleBridgeDiscovery(bridgeInfo)
    }
    expect(getDeviceInfo).toHaveBeenCalledTimes(4)
    expect(platform.wiredBridges.has(BRIDGE_ID)).toBe(false)

    getButtonGroupsFromDevice.mockImplementation(async device => buttonGroup(device))
    for (let elapsed = 195; elapsed <= 240; elapsed += 15) {
      await vi.advanceTimersByTimeAsync(15_000)
      await platform.handleBridgeDiscovery(bridgeInfo)
    }
    expect(getDeviceInfo).toHaveBeenCalledTimes(5)
    expect(platform.wiredBridges.has(BRIDGE_ID)).toBe(true)
    expect(platform.accessories.has(added.SerialNumber)).toBe(true)
  })

  it('starts a fresh retry cycle after a transport disconnect and subsequent reconnect', async () => {
    const { platform } = await startMixedSetup(Infinity)
    await vi.advanceTimersByTimeAsync(900_000)
    expect(getDeviceInfo).toHaveBeenCalledTimes(7)

    subscribe.mockRejectedValueOnce(new Error('bridge unavailable'))
    platform.bridgeMgr.get(BRIDGE_ID).emit('disconnected')
    await vi.advanceTimersByTimeAsync(0)
    expect(getDeviceInfo).toHaveBeenCalledTimes(7)

    getButtonGroupsFromDevice.mockImplementation(async device => buttonGroup(device))
    await platform.handleBridgeDiscovery(bridgeInfo)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(getDeviceInfo).toHaveBeenCalledTimes(8)
    expect(platform.wiredBridges.has(BRIDGE_ID)).toBe(true)
    expect(platform.accessories.has(added.SerialNumber)).toBe(true)
  })

  it.each([true, false])('runs a queued full refresh after a partial retry (retry succeeds: %s)', async (succeeds) => {
    const { platform } = await startMixedSetup(2)
    const paired = pico('4')
    let finishRead: () => void = () => {}
    getButtonGroupsFromDevice.mockImplementationOnce(device => new Promise((resolve, reject) => {
      finishRead = () => succeeds ? resolve(buttonGroup(device)) : reject(new Error('temporary read failure'))
    }))
    await vi.advanceTimersByTimeAsync(10_000)

    getDeviceInfo.mockResolvedValue([...mixedInventory, paired])
    platform.processAllDevices(platform.bridgeMgr.get(BRIDGE_ID))
    finishRead()
    await vi.advanceTimersByTimeAsync(0)

    expect(getDeviceInfo).toHaveBeenCalledTimes(3)
    expect(platform.accessories.has(paired.SerialNumber)).toBe(true)
    expect(platform.wiredBridges.has(BRIDGE_ID)).toBe(true)
  })

  it('retries a failed full refresh with full inventory scope', async () => {
    const { platform } = await startMixedSetup(2)
    const paired = pico('4')
    getDeviceInfo
      .mockRejectedValueOnce(new Error('temporary inventory failure'))
      .mockResolvedValue([...mixedInventory, paired])

    platform.processAllDevices(platform.bridgeMgr.get(BRIDGE_ID))
    await vi.advanceTimersByTimeAsync(30_000)

    expect(getDeviceInfo).toHaveBeenCalledTimes(3)
    expect(platform.accessories.has(paired.SerialNumber)).toBe(true)
    expect(platform.wiredBridges.has(BRIDGE_ID)).toBe(true)
  })

  it('does not leave subscriptions behind when accessory registration fails', async () => {
    getDeviceInfo.mockResolvedValue([...INVENTORY, healthy])
    getButtonGroupsFromDevice.mockImplementation(async () => buttonGroup(healthy))
    const platform = makePlatform()
    platform.api.registerPlatformAccessories.mockImplementationOnce(() => {
      throw new Error('temporary registration failure')
    })

    await platform.handleBridgeDiscovery(bridgeInfo)
    await vi.advanceTimersByTimeAsync(0)
    expect(platform.accessories.has(healthy.SerialNumber)).toBe(false)
    expect(subscribeToButton).not.toHaveBeenCalled()
    expect(platform.listenerCount('unsolicited')).toBe(0)

    await vi.advanceTimersByTimeAsync(10_000)
    expect(platform.accessories.has(healthy.SerialNumber)).toBe(true)
    expect(subscribeToButton).toHaveBeenCalledTimes(1)
    expect(platform.listenerCount('unsolicited')).toBe(1)
  })

  it('recovers after a reconnect drains an in-flight device read', async () => {
    getDeviceInfo.mockResolvedValue([...INVENTORY, healthy, cached])
    let finishRead: (groups: unknown[]) => void = () => {}
    getButtonGroupsFromDevice
      .mockImplementationOnce(async () => buttonGroup(healthy))
      .mockReturnValueOnce(new Promise((resolve) => {
        finishRead = resolve
      }))
      .mockImplementation(async () => buttonGroup(cached))
    const platform = makePlatform()

    await platform.handleBridgeDiscovery(bridgeInfo)
    await vi.advanceTimersByTimeAsync(0)
    await platform.handleBridgeDiscovery(bridgeInfo)
    await vi.advanceTimersByTimeAsync(30_000 + 10_000)
    expect(platform.wiredBridges.has(BRIDGE_ID)).toBe(true)
    expect(getDeviceInfo).toHaveBeenCalledTimes(2)
    expect(platform.api.registerPlatformAccessories).toHaveBeenCalledTimes(2)

    finishRead(buttonGroup(cached))
    await vi.advanceTimersByTimeAsync(0)
    expect(platform.api.registerPlatformAccessories).toHaveBeenCalledTimes(2)
    expect(subscribeToButton).toHaveBeenCalledTimes(3)
  })
})
