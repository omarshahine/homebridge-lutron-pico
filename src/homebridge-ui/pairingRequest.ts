import forge from 'node-forge'

export interface PairingRequest {
  /** PKCS#1 private key, stored as the bridge's `key` secret. */
  keyPem: string
  /** PKCS#10 request the bridge signs during pairing. */
  csrPem: string
}

/** Generate a fresh RSA key and a certificate signing request for it. */
export async function createPairingRequest(): Promise<PairingRequest> {
  const keys = await new Promise<forge.pki.rsa.KeyPair>((resolve, reject) => {
    forge.pki.rsa.generateKeyPair({ bits: 2048 }, (err, keyPair) => {
      // forge passes `null` (not `undefined`) as the error on success.
      if (err) {
        reject(err)
      } else {
        resolve(keyPair)
      }
    })
  })

  const csr = forge.pki.createCertificationRequest()
  csr.publicKey = keys.publicKey
  csr.setSubject([
    {
      name: 'commonName',
      value: 'homebridge-lutron-caseta-leap',
    },
  ])
  csr.sign(keys.privateKey)

  return {
    keyPem: forge.pki.privateKeyToPem(keys.privateKey),
    csrPem: forge.pki.certificationRequestToPem(csr),
  }
}
