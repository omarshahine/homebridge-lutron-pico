import type { PlatformAccessory, Service } from 'homebridge'
import type { ButtonDefinition, ButtonGroupDefinition, OneButtonStatusEvent, Response, SmartBridge } from 'lutron-leap'

import type { DeviceWireResult, LutronPicoPlatform } from './platform.js'

import { ExceptionDetail } from 'lutron-leap'

import { picoAssociation, type PicoButtonPreset } from './picoFilter.js'
import { DeviceWireResultType, withTimeout } from './platform.js'

// DeviceType -> ButtonNumber -> human-readable label and stable order in
// Apple's Home app. Index orders the buttons top-to-bottom on the physical
// remote.
const BUTTON_MAP = new Map<string, Map<number, { label: string, index: number }>>([
  ['Pico2Button', new Map([
    [0, { label: 'On', index: 1 }],
    [2, { label: 'Off', index: 2 }],
  ])],
  ['Pico2ButtonRaiseLower', new Map([
    [0, { label: 'On', index: 1 }],
    [2, { label: 'Off', index: 4 }],
    [3, { label: 'Raise', index: 2 }],
    [4, { label: 'Lower', index: 3 }],
  ])],
  ['Pico3Button', new Map([
    [0, { label: 'On', index: 1 }],
    [1, { label: 'Center', index: 2 }],
    [2, { label: 'Off', index: 3 }],
  ])],
  ['Pico3ButtonRaiseLower', new Map([
    [0, { label: 'On', index: 1 }],
    [1, { label: 'Center', index: 3 }],
    [2, { label: 'Off', index: 5 }],
    [3, { label: 'Raise', index: 2 }],
    [4, { label: 'Lower', index: 4 }],
  ])],
  ['Pico4Button2Group', new Map([
    [1, { label: 'Group 1 On', index: 1 }],
    [2, { label: 'Group 1 Off', index: 2 }],
    [3, { label: 'Group 2 On', index: 3 }],
    [4, { label: 'Group 2 Off', index: 4 }],
  ])],
  ['Pico4ButtonScene', new Map([
    [1, { label: 'Button 1', index: 1 }],
    [2, { label: 'Button 2', index: 2 }],
    [3, { label: 'Button 3', index: 3 }],
    [4, { label: 'Button 4', index: 4 }],
  ])],
  ['Pico4ButtonZone', new Map([
    [1, { label: 'Button 1', index: 1 }],
    [2, { label: 'Button 2', index: 2 }],
    [3, { label: 'Button 3', index: 3 }],
    [4, { label: 'Button 4', index: 4 }],
  ])],
  ['PaddleSwitchPico', new Map([
    [0, { label: 'On', index: 1 }],
    [2, { label: 'Off', index: 2 }],
  ])],
])

// Reconfiguration can drain an in-flight LEAP read without settling it.
const DEVICE_READ_TIMEOUT_MS = 30_000

const HANDLER_KEY_DISCONNECT = '__lpDisconnectHandler'
const HANDLER_KEY_UNSOLICITED = '__lpUnsolicitedHandler'

export class PicoRemote {
  private services: Map<string, Service> = new Map()

  constructor(
    private readonly platform: LutronPicoPlatform,
    private readonly accessory: PlatformAccessory,
    private readonly bridge: SmartBridge,
  ) {}

  public async initialize(): Promise<DeviceWireResult> {
    const fullName = this.accessory.context.device.FullyQualifiedName.join(' ')
    const deviceType: string = this.accessory.context.device.DeviceType

    const dentry = BUTTON_MAP.get(deviceType)
    if (!dentry) {
      return { kind: DeviceWireResultType.Skipped, reason: `Pico variant ${deviceType} not yet supported` }
    }

    let rawBgs: Array<ButtonGroupDefinition | ExceptionDetail>
    try {
      rawBgs = await withTimeout(
        this.bridge.getButtonGroupsFromDevice(this.accessory.context.device), DEVICE_READ_TIMEOUT_MS, 'button group read',
      )
    } catch (e) {
      return { kind: DeviceWireResultType.Error, reason: `Failed to get button groups for ${fullName}: ${e}` }
    }

    for (const bg of rawBgs) {
      if (bg instanceof ExceptionDetail) {
        return { kind: DeviceWireResultType.Skipped, reason: `${fullName}: button group has been removed` }
      }
    }
    const bgs = rawBgs as ButtonGroupDefinition[]

    let buttons: ButtonDefinition[] = []
    for (const bg of bgs) {
      try {
        buttons = buttons.concat(await withTimeout(this.bridge.getButtonsFromGroup(bg), DEVICE_READ_TIMEOUT_MS, 'button read'))
      } catch (e) {
        return { kind: DeviceWireResultType.Error, reason: `Failed to get buttons from group ${bg.href}: ${e}` }
      }
    }

    // Cheap path: any zone wiring -> associated, no need to fetch presets.
    const zoneCheck = picoAssociation(bgs, [])
    if (zoneCheck.associated) {
      return { kind: DeviceWireResultType.Skipped, reason: `Pico is associated in Lutron app (${zoneCheck.reason})` }
    }

    // Deep path: every button on a Pico carries ProgrammingModelType
    // 'SingleActionProgrammingModel' regardless of programming, so the only
    // ground truth is whether the linked Preset has any assignments. Fetch
    // ProgrammingModel -> Preset for each button, then re-run the filter.
    const buttonPresets: PicoButtonPreset[] = []
    for (const b of buttons) {
      const pmHref = (b.ProgrammingModel as { href?: string } | undefined)?.href
      if (!pmHref) {
        buttonPresets.push({ buttonHref: b.href, presetHref: null, preset: null })
        continue
      }
      let pm: { Preset?: { href?: string } } | undefined
      try {
        const resp = await withTimeout(this.bridge.getHref({ href: pmHref }), DEVICE_READ_TIMEOUT_MS, 'programming model read') as any
        pm = resp?.ProgrammingModel ?? resp
      } catch (e) {
        return { kind: DeviceWireResultType.Error, reason: `Failed to read programming model ${pmHref}: ${e}` }
      }
      const presetHref = pm?.Preset?.href
      if (!presetHref) {
        buttonPresets.push({ buttonHref: b.href, presetHref: null, preset: null })
        continue
      }
      try {
        const resp = await withTimeout(this.bridge.getHref({ href: presetHref }), DEVICE_READ_TIMEOUT_MS, 'preset read') as any
        const preset = resp?.Preset ?? resp
        buttonPresets.push({ buttonHref: b.href, presetHref, preset })
      } catch (e) {
        return { kind: DeviceWireResultType.Error, reason: `Failed to read preset ${presetHref}: ${e}` }
      }
    }

    const presetCheck = picoAssociation(bgs, buttonPresets)
    if (presetCheck.associated) {
      return { kind: DeviceWireResultType.Skipped, reason: `Pico is associated in Lutron app (${presetCheck.reason})` }
    }

    const info = this.accessory.getService(this.platform.api.hap.Service.AccessoryInformation)!
    info
      .setCharacteristic(this.platform.api.hap.Characteristic.Manufacturer, 'Lutron Electronics Co., Inc')
      .setCharacteristic(this.platform.api.hap.Characteristic.Model, this.accessory.context.device.ModelNumber)
      .setCharacteristic(this.platform.api.hap.Characteristic.Name, fullName)
      .setCharacteristic(this.platform.api.hap.Characteristic.SerialNumber, this.accessory.context.device.SerialNumber.toString())

    // ConfiguredName is the user-mutable display name in the Home app.
    // Set it from Lutron only on first registration; afterward leave it alone
    // so any rename the user makes (via Home app or homeclaw-cli) persists
    // across bridge restarts and deviceheard-triggered re-wires. The Name
    // characteristic above stays in sync with the Lutron-side FullyQualifiedName
    // as a fallback for HomeKit clients that don't honor ConfiguredName.
    if (!this.accessory.context.configuredNameInitialized) {
      info.setCharacteristic(this.platform.api.hap.Characteristic.ConfiguredName, fullName)
      this.accessory.context.configuredNameInitialized = true
    }

    const labelSvc = this.accessory.getService(this.platform.api.hap.Service.ServiceLabel)
      || this.accessory.addService(this.platform.api.hap.Service.ServiceLabel)
    labelSvc.setCharacteristic(
      this.platform.api.hap.Characteristic.ServiceLabelNamespace,
      this.platform.api.hap.Characteristic.ServiceLabelNamespace.ARABIC_NUMERALS,
    )

    const supportedButtons: ButtonDefinition[] = []
    for (const button of buttons) {
      const alias = dentry.get(button.ButtonNumber)
      if (alias === undefined) {
        this.platform.log.warn(`No alias for button ${button.ButtonNumber} on ${deviceType}; skipping`)
        continue
      }

      const service
        = this.accessory.getServiceById(this.platform.api.hap.Service.StatelessProgrammableSwitch, alias.label)
          || this.accessory.addService(
            this.platform.api.hap.Service.StatelessProgrammableSwitch,
            button.Name,
            alias.label,
          )

      service.addLinkedService(labelSvc)
      service.setCharacteristic(this.platform.api.hap.Characteristic.Name, alias.label)
      service.setCharacteristic(this.platform.api.hap.Characteristic.ServiceLabelIndex, alias.index)

      // Single-press only: every Press event fires SINGLE_PRESS. Maximally
      // reliable; no state machine to lose Releases.
      service.getCharacteristic(this.platform.api.hap.Characteristic.ProgrammableSwitchEvent)
        .setProps({
          maxValue: this.platform.api.hap.Characteristic.ProgrammableSwitchEvent.SINGLE_PRESS,
          validValues: [this.platform.api.hap.Characteristic.ProgrammableSwitchEvent.SINGLE_PRESS],
        })

      this.services.set(button.href, service)

      supportedButtons.push(button)
    }

    return { kind: DeviceWireResultType.Success, activate: () => this.activate(fullName, supportedButtons) }
  }

  private activate(fullName: string, buttons: ButtonDefinition[]): void {
    for (const button of buttons) {
      this.platform.log.debug(`Subscribing ${fullName} to ${button.href}`)
      this.bridge.client.subscribe(`${button.href}/status/event`, this.handleEvent.bind(this)).catch((e) => {
        this.platform.log.error(`Failed to subscribe ${fullName} (${button.href}): ${e}. Button presses on this Pico will not reach HomeKit.`)
      })
    }

    // One disconnect handler per accessory. If initialize() runs again (e.g.
    // after a deviceheard refresh), we replace it instead of stacking another.
    const accAny = this.accessory as unknown as Record<string, unknown>
    const prevDisconnect = accAny[HANDLER_KEY_DISCONNECT] as ((..._args: any[]) => void) | undefined
    if (prevDisconnect) {
      this.bridge.removeListener('disconnected', prevDisconnect)
    }
    const onDisconnect = () => {
      this.platform.log.info(`Bridge disconnected; re-subscribing ${buttons.length} button(s) on ${fullName}`)
      for (const button of buttons) {
        this.platform.log.debug(`Re-subscribing ${button.href} after disconnect`)
        this.bridge.client.subscribe(`${button.href}/status/event`, this.handleEvent.bind(this)).catch((e) => {
          this.platform.log.error(`Failed to re-subscribe ${button.href} on ${fullName} after disconnect: ${e}`)
        })
      }
    }
    this.bridge.on('disconnected', onDisconnect)
    accAny[HANDLER_KEY_DISCONNECT] = onDisconnect

    // Same idea for the platform-level unsolicited fallback.
    const prevUnsolicited = accAny[HANDLER_KEY_UNSOLICITED] as ((..._args: any[]) => void) | undefined
    if (prevUnsolicited) {
      this.platform.removeListener('unsolicited', prevUnsolicited)
    }
    const onUnsolicited = this.handleUnsolicited.bind(this)
    this.platform.on('unsolicited', onUnsolicited)
    accAny[HANDLER_KEY_UNSOLICITED] = onUnsolicited
  }

  private handleEvent(response: Response): void {
    const evt = (response.Body as OneButtonStatusEvent).ButtonStatus
    const action = evt.ButtonEvent.EventType
    const fullName = this.accessory.context.device.FullyQualifiedName.join(' ')

    // Single-press model: only Press fires HomeKit. Release and LongHold are
    // intentionally dropped, but we still log them at debug so "I pressed it
    // and nothing happened" is diagnosable - if you only ever see Release
    // events for a button the bridge or firmware is in a weird state.
    if (action !== 'Press') {
      this.platform.log.debug(`Ignoring ${action} event on ${fullName} (${evt.Button.href})`)
      return
    }

    const service = this.services.get(evt.Button.href)
    if (!service) {
      this.platform.log.warn(`Got button event for unknown href ${evt.Button.href} on ${fullName}; press will not reach HomeKit`)
      return
    }

    this.platform.log.info(`Button press on ${fullName} (${evt.Button.href})`)
    try {
      service.getCharacteristic(this.platform.api.hap.Characteristic.ProgrammableSwitchEvent)
        .updateValue(this.platform.api.hap.Characteristic.ProgrammableSwitchEvent.SINGLE_PRESS)
    } catch (e) {
      this.platform.log.error(`Failed to update ProgrammableSwitchEvent for ${fullName} (${evt.Button.href}): ${e}`)
    }
  }

  private handleUnsolicited(response: Response): void {
    if (response.Header.MessageBodyType !== 'OneButtonStatusEvent') {
      this.platform.log.debug(`Ignoring unsolicited ${response.Header.MessageBodyType} on ${response.Header.Url ?? '(no url)'}`)
      return
    }
    const href = (response.Body as OneButtonStatusEvent)?.ButtonStatus.Button.href
    if (this.services.has(href)) {
      this.platform.log.warn(`Unsolicited event for known button ${href}; handling anyway (per-button subscription may be stale)`)
      this.handleEvent(response)
    } else {
      // Not for any of our buttons. Could belong to another accessory on the
      // same bridge; debug-log so we can tell the difference between "bridge
      // is silent" and "bridge is talking but we're filtering it".
      this.platform.log.debug(`Unsolicited button event for href ${href} not handled by ${this.accessory.context.device.FullyQualifiedName.join(' ')}`)
    }
  }
}
