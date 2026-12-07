/**
 * Per-project APK signing keys: an RSA key from WebCrypto plus a self-signed
 * X.509 certificate, as the PEM pair exportAndroidApk's signingKey option takes.
 * Stored in state.settings.popt.browserOnly.apkKey (see Settings.js and rprojects.browserOnly).
 */

let loadForge = async () => (await import('https://cdn.jsdelivr.net/npm/node-forge@1.4.0/+esm')).default;

let pem = (label, der) => {
  let bin = '';
  let bytes = new Uint8Array(der);
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  let b64 = btoa(bin).replace(/.{1,64}/g, '$&\n');
  return `-----BEGIN ${label}-----\n${b64}-----END ${label}-----\n`;
};

/**
 * @param {string} commonName certificate subject CN, e.g. the project name
 * @returns {Promise<{ keyPem: string, certPem: string }>}
 */
export async function generateApkSigningKey(commonName) {
  let forge = await loadForge();
  let pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  let keyPem = pem('PRIVATE KEY', await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  let publicPem = pem('PUBLIC KEY', await crypto.subtle.exportKey('spki', pair.publicKey));

  let cert = forge.pki.createCertificate();
  cert.publicKey = forge.pki.publicKeyFromPem(publicPem);
  // Positive 16-byte serial (high bit cleared).
  let serial = crypto.getRandomValues(new Uint8Array(16));
  serial[0] &= 0x7f;
  cert.serialNumber = [...serial].map(b => b.toString(16).padStart(2, '0')).join('');
  cert.validity.notBefore = new Date();
  // Android checks validity only at install time, but Play requires it to outlast 2033.
  cert.validity.notAfter = new Date();
  cert.validity.notAfter.setFullYear(cert.validity.notBefore.getFullYear() + 50);
  let subject = [
    { name: 'commonName', value: String(commonName || 'Webfoundry App').slice(0, 64) },
    { name: 'organizationName', value: 'Webfoundry' },
  ];
  cert.setSubject(subject);
  cert.setIssuer(subject);
  cert.sign(forge.pki.privateKeyFromPem(keyPem), forge.md.sha256.create());
  return { keyPem, certPem: forge.pki.certificateToPem(cert) };
}

/** One file holding both PEM blocks: what Export APK Key downloads and Import APK Key reads. */
export let apkSigningKeyFile = ({ keyPem, certPem }) => `${keyPem.trim()}\n${certPem.trim()}\n`;

/**
 * Reads a PEM file with an RSA private key (PKCS#8 or PKCS#1) and its certificate, in any order.
 * Throws when either is missing, or when the certificate isn't for that key.
 * @returns {Promise<{ keyPem: string, certPem: string }>}
 */
export async function parseApkSigningKey(text) {
  let forge = await loadForge();
  let block = re => text.match(re)?.[0];
  let keyBlock = block(/-----BEGIN (RSA )?PRIVATE KEY-----[\s\S]+?-----END (RSA )?PRIVATE KEY-----/);
  let certBlock = block(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/);
  if (/-----BEGIN (EC|ENCRYPTED) PRIVATE KEY-----/.test(text) && !keyBlock) throw new Error('Only unencrypted RSA keys are supported.');
  if (!keyBlock) throw new Error('No private key found (expected a "BEGIN PRIVATE KEY" block).');
  if (!certBlock) throw new Error('No certificate found (expected a "BEGIN CERTIFICATE" block).');
  let key, cert;
  try { key = forge.pki.privateKeyFromPem(keyBlock) } catch (err) { throw new Error(`Unreadable private key: ${err.message}`) }
  try { cert = forge.pki.certificateFromPem(certBlock) } catch (err) { throw new Error(`Unreadable certificate: ${err.message}`) }
  if (!cert.publicKey?.n || cert.publicKey.n.compareTo(key.n) !== 0 || cert.publicKey.e.compareTo(key.e) !== 0) throw new Error("The certificate doesn't belong to this private key.");
  let keyPem = forge.pki.privateKeyInfoToPem(forge.pki.wrapRsaPrivateKey(forge.pki.privateKeyToAsn1(key)));
  return { keyPem, certPem: forge.pki.certificateToPem(cert) };
}
