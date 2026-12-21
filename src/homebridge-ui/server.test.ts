import type { PairingRequest } from './pairingRequest.js'

import { createPublicKey } from 'node:crypto'
import { EventEmitter } from 'node:events'

import forge from 'node-forge'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { createPairingRequest } from './pairingRequest.js'

const fake = vi.hoisted(() => ({
  handlers: {} as Record<string, (body: any) => Promise<void>>,
  events: [] as { event: string, data: any }[],
  leapConnect: async () => {},
  leapArgs: [] as unknown[],
  accessResponse: {} as any,
  certResponse: {} as any,
  pairRequests: [] as unknown[][],
  pairingArgs: [] as unknown[],
  generated: [] as PairingRequest[],
}))

// Run the real code, and keep what it returned so tests can check for that key.
vi.mock('./pairingRequest.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('./pairingRequest.js')>()
  return {
    createPairingRequest: async () => {
      const request = await original.createPairingRequest()
      fake.generated.push(request)
      return request
    },
  }
})

// The real base class talks to the Homebridge UI over IPC.
vi.mock('@homebridge/plugin-ui-utils', () => ({
  HomebridgePluginUiServer: class {
    onRequest(path: string, handler: (body: any) => Promise<void>) {
      fake.handlers[path] = handler
    }

    pushEvent(event: string, data: any) {
      fake.events.push({ event, data })
    }

    ready() {}
  },
}))

vi.mock('lutron-leap', () => ({
  BridgeFinder: class extends EventEmitter {
    beginSearching() {}
  },
  LeapClient: class {
    constructor(...args: unknown[]) {
      fake.leapArgs = args
    }

    connect() {
      return fake.leapConnect()
    }
  },
  PairingClient: class extends EventEmitter {
    constructor(...args: unknown[]) {
      super()
      fake.pairingArgs = args
    }

    async connect() {
      setTimeout(() => this.emit('message', fake.accessResponse), 0)
    }

    requestPair(...args: unknown[]) {
      fake.pairRequests.push(args)
      setTimeout(() => this.emit('message', fake.certResponse), 0)
    }
  },
}))

const target = { bridgeid: 'ABCDEF12', ipAddr: '192.0.2.1' }
let secrets: { ca: string, key: string, cert: string }

function selfSignedCert(keyPem: string): string {
  const privateKey = forge.pki.privateKeyFromPem(keyPem)
  const cert = forge.pki.createCertificate()
  cert.publicKey = forge.pki.setRsaPublicKey(privateKey.n, privateKey.e)
  cert.setSubject([{ name: 'commonName', value: 'test' }])
  cert.setIssuer([{ name: 'commonName', value: 'test' }])
  cert.sign(privateKey)
  return forge.pki.certificateToPem(cert)
}

/** Every string inside a value, including error messages, stacks and causes. */
function stringsIn(value: unknown, seen = new Set<unknown>()): string[] {
  if (typeof value === 'string') {
    return [value]
  }
  if (value === null || typeof value !== 'object' || seen.has(value)) {
    return []
  }
  seen.add(value)
  return Reflect.ownKeys(value).flatMap(key => stringsIn((value as any)[key], seen))
}

/** Drop line breaks, both real ones and ones escaped by JSON. */
function unwrap(text: string): string {
  return text.replace(/\\[rn]|\s/g, '')
}

/** Check for each PEM body, whole or in part, however it is wrapped. */
function expectNoPemBody(text: string, pems: string[]) {
  expect(pems.length).toBeGreaterThan(0)
  for (const pem of pems) {
    const lines = pem.trim().split(/\r?\n/).filter(l => !l.startsWith('-----'))
    expect(lines.length).toBeGreaterThan(1)
    for (const part of [pem, lines.join(''), ...lines.filter(l => l.length > 20)]) {
      expect(unwrap(text)).not.toContain(unwrap(part))
    }
  }
}

function expectNoCredentials(value: unknown, pems: string[]) {
  for (const text of stringsIn(value)) {
    expect(text).not.toMatch(/-----(?:BEGIN|END)/)
    expectNoPemBody(text, pems)
  }
}

function eventsNamed(name: string) {
  return fake.events.filter(e => e.event === name).map(e => e.data)
}

beforeAll(async () => {
  const { keyPem } = await createPairingRequest()
  const cert = selfSignedCert(keyPem)
  secrets = { ca: selfSignedCert((await createPairingRequest()).keyPem), key: keyPem, cert }
  await import('./server.js')
})

beforeEach(() => {
  fake.events.length = 0
  fake.pairRequests.length = 0
  fake.generated.length = 0
  fake.leapArgs = []
  fake.pairingArgs = []
  fake.leapConnect = async () => {}
  fake.accessResponse = { Header: { StatusCode: '200 OK' }, Body: { Status: { Permissions: ['Public', 'PhysicalAccess'] } } }
  fake.certResponse = {
    Header: { StatusCode: '200 OK' },
    Body: { SigningResult: { Certificate: secrets.cert, RootCertificate: secrets.ca } },
  }
})

describe('/connect', () => {
  it('connects with the credentials and reports a plain result', async () => {
    await fake.handlers['/connect']({ ...target, secrets })

    expect(fake.leapArgs).toEqual([target.ipAddr, 8081, secrets.ca, secrets.key, secrets.cert])
    expect(eventsNamed('toast').length).toBeGreaterThan(0)
    expect(eventsNamed('connected')).toEqual([target.bridgeid])
    expectNoCredentials(fake.events, Object.values(secrets))
  })

  it('reports a plain reason when the connection fails', async () => {
    fake.leapConnect = async () => {
      throw new Error('connect ECONNREFUSED')
    }

    const error = await fake.handlers['/connect']({ ...target, secrets }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toBe('connect ECONNREFUSED')
    expect(eventsNamed('failed')).toEqual([{ bridgeid: target.bridgeid, reason: 'connect ECONNREFUSED' }])
    expect(eventsNamed('connected')).toEqual([])
    expectNoCredentials([fake.events, error], Object.values(secrets))
  })
})

describe('/associate', () => {
  it('hands the credentials to the page only through the associated event', async () => {
    await fake.handlers['/associate'](target)

    expect(fake.pairingArgs).toEqual([target.ipAddr, 8083])
    expect(fake.generated).toHaveLength(1)

    // The page saves this event to the plugin config.
    expect(eventsNamed('associated')).toEqual([{
      ...target,
      secrets: { bridgeid: target.bridgeid, ca: secrets.ca, cert: secrets.cert, key: fake.generated[0].keyPem },
    }])
    const { ca, cert, key } = eventsNamed('associated')[0].secrets
    expect(eventsNamed('toast').length).toBeGreaterThan(0)
    expectNoCredentials(fake.events.filter(e => e.event !== 'associated'), [ca, cert, key])
  })

  it('sends the bridge a signed request for the saved key, and never the key', async () => {
    await fake.handlers['/associate'](target)

    expect(fake.pairRequests).toHaveLength(1)
    expect(fake.pairRequests[0]).toHaveLength(1)
    const sent = fake.pairRequests[0][0] as string
    const savedKey: string = eventsNamed('associated')[0].secrets.key

    // Exactly one PEM block, and it is a certificate request.
    expect(sent.match(/-----BEGIN [^-]+-----/g)).toEqual(['-----BEGIN CERTIFICATE REQUEST-----'])
    expect(sent).not.toContain('PRIVATE KEY')
    expectNoPemBody(sent, [savedKey])

    const csr = forge.pki.certificationRequestFromPem(sent)
    expect(csr.verify()).toBe(true)
    const requested = createPublicKey(forge.pki.publicKeyToPem(csr.publicKey!))
    expect(requested.equals(createPublicKey(savedKey))).toBe(true)
  })

  it('reports only the status when the bridge refuses the request', async () => {
    fake.certResponse.Header.StatusCode = '401 Unauthorized'

    const error = await fake.handlers['/associate'](target).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toBe('bad CSR response: 401 Unauthorized')
    expect(eventsNamed('associated')).toEqual([])

    // The key exists by now, and the refused response still holds certificates.
    expect(fake.generated).toHaveLength(1)
    expectNoCredentials([fake.events, error], [secrets.ca, secrets.cert, fake.generated[0].keyPem])
  })

  it('rejects with an error when the button press is not confirmed', async () => {
    fake.accessResponse.Body = { Status: { Permissions: ['Public'] }, Certificate: secrets.cert }

    const error = await fake.handlers['/associate'](target).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toBe('unexpected pairing result')
    expect(fake.pairRequests).toEqual([])
    expect(eventsNamed('associated')).toEqual([])
    expectNoCredentials([fake.events, error], [secrets.cert])
  })
})
