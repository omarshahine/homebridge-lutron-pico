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
}))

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

function expectNoCredentials(value: unknown) {
  const text = value instanceof Error ? `${value.message} ${value.stack}` : JSON.stringify(value)
  expect(text).not.toMatch(/-----(?:BEGIN|END)/)
  for (const pem of Object.values(secrets)) {
    for (const line of pem.split(/\r?\n/).filter(l => l.length > 20 && !l.startsWith('-----'))) {
      expect(text).not.toContain(line)
    }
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
    expectNoCredentials(fake.events)
  })

  it('reports a plain reason when the connection fails', async () => {
    fake.leapConnect = async () => {
      throw new Error('connect ECONNREFUSED')
    }

    await expect(fake.handlers['/connect']({ ...target, secrets })).rejects.toThrow('connect ECONNREFUSED')
    expect(eventsNamed('failed')).toEqual([{ bridgeid: target.bridgeid, reason: 'connect ECONNREFUSED' }])
    expectNoCredentials(fake.events)
  })
})

describe('/associate', () => {
  it('hands the credentials to the page only through the associated event', async () => {
    await fake.handlers['/associate'](target)

    // The page saves this event to the plugin config.
    const [associated] = eventsNamed('associated')
    expect(associated).toMatchObject({ ...target, secrets: { bridgeid: target.bridgeid, ca: secrets.ca, cert: secrets.cert } })
    expect(associated.secrets.key).toMatch(/^-----BEGIN RSA PRIVATE KEY-----/)
    expect(eventsNamed('toast').length).toBeGreaterThan(0)
    expectNoCredentials(fake.events.filter(e => e.event !== 'associated'))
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
    for (const line of savedKey.split(/\r?\n/).filter(l => l.length > 20 && !l.startsWith('-----'))) {
      expect(sent).not.toContain(line)
    }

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
    expectNoCredentials(error)
    expectNoCredentials(fake.events)
    expect(eventsNamed('associated')).toEqual([])
  })

  it('rejects with an error when the button press is not confirmed', async () => {
    fake.accessResponse.Body.Status.Permissions = ['Public']

    await expect(fake.handlers['/associate'](target)).rejects.toThrow('unexpected pairing result')
    expect(eventsNamed('associated')).toEqual([])
  })
})
