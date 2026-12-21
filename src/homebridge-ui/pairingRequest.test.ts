import { Buffer } from 'node:buffer'
import { createPrivateKey, createPublicKey, verify } from 'node:crypto'

import forge from 'node-forge'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createPairingRequest } from './pairingRequest.js'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('createPairingRequest', () => {
  it('returns a PEM key and a CSR signed by that key', async () => {
    const { keyPem, csrPem } = await createPairingRequest()

    // Parse the key with Node, so forge is not only checked against itself.
    expect(keyPem).toMatch(/^-----BEGIN RSA PRIVATE KEY-----\r?\n/)
    const key = createPrivateKey(keyPem)
    expect(key.asymmetricKeyType).toBe('rsa')
    expect(key.asymmetricKeyDetails?.modulusLength).toBe(2048)

    expect(csrPem).toMatch(/^-----BEGIN CERTIFICATE REQUEST-----\r?\n/)
    const csr = forge.pki.certificationRequestFromPem(csrPem)
    expect(csr.subject.getField('CN').value).toBe('homebridge-lutron-caseta-leap')
    expect(csr.verify()).toBe(true)

    // The CSR carries the public half of the returned key.
    const publicKey = createPublicKey(key)
    expect(createPublicKey(forge.pki.publicKeyToPem(csr.publicKey!)).equals(publicKey)).toBe(true)

    // Verify the signature over the original DER with Node's crypto as well.
    const der = forge.asn1.fromDer(forge.pem.decode(csrPem)[0].body)
    const [info, , signature] = der.value as forge.asn1.Asn1[]
    const signed = Buffer.from(forge.asn1.toDer(info).getBytes(), 'binary')
    // A BIT STRING starts with a byte that counts its unused bits.
    const signatureBytes = Buffer.from((signature as any).bitStringContents ?? signature.value as string, 'binary').subarray(1)
    expect(verify('sha1', signed, publicKey, signatureBytes)).toBe(true)

    signed[signed.length - 1] ^= 1
    expect(verify('sha1', signed, publicKey, signatureBytes)).toBe(false)
  })

  it('rejects when key generation fails', async () => {
    vi.spyOn(forge.pki.rsa, 'generateKeyPair').mockImplementation(((_options: unknown, callback: (err: Error) => void) => {
      callback(new Error('no entropy'))
    }) as any)

    await expect(createPairingRequest()).rejects.toThrow('no entropy')
  })
})
