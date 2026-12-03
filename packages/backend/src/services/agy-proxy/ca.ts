import 'reflect-metadata';
import { isIP } from 'node:net';

import * as x509 from '@peculiar/x509';

import { logger } from '../../utils/logger';
import { AGY_SETTING_KEYS, type AgySettingsStore, type CaInfo } from './types';

x509.cryptoProvider.set(globalThis.crypto);

const DAY_MS = 24 * 60 * 60 * 1000;

/** The CA is valid for this many years from creation. */
export const CA_VALIDITY_YEARS = 5;
/** Per-host leaf certificates are valid for this long. */
export const LEAF_VALIDITY_MS = 30 * DAY_MS;
/** Renew a host's leaf once it expires within this window. */
export const LEAF_RENEW_WITHIN_MS = 7 * DAY_MS;
/** A stored CA this close to expiry logs a warning. It is never rotated automatically. */
export const CA_EXPIRY_WARN_MS = 30 * DAY_MS;

const CA_SUBJECT = 'CN=Plexus agy proxy CA, O=Plexus';
const EC_KEY_ALGORITHM = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const SIGNING_ALGORITHM = { name: 'ECDSA', hash: 'SHA-256' } as const;

export interface CaMaterial {
  cert: x509.X509Certificate;
  certPem: string;
  /** Private key used to sign leaf certificates. Never exposed outside the proxy. */
  signingKey: CryptoKey;
}

/** One ECDSA P-256 key pair shared by every per-host leaf certificate. */
export interface LeafKey {
  publicKey: CryptoKey;
  /** PKCS#8 PEM, as Bun.serve expects for `tls.key`. */
  privateKeyPem: string;
}

function randomSerialNumber(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[0] = (bytes[0] ?? 0) & 0x7f; // keep the DER integer positive
  if (bytes[0] === 0) bytes[0] = 1;
  return Buffer.from(bytes).toString('hex');
}

function yearsFrom(date: Date, years: number): Date {
  const result = new Date(date.getTime());
  result.setUTCFullYear(result.getUTCFullYear() + years);
  return result;
}

async function importPrivateKey(pem: string): Promise<CryptoKey> {
  const der = x509.PemConverter.decodeFirst(pem);
  return crypto.subtle.importKey('pkcs8', der, EC_KEY_ALGORITHM, false, ['sign']);
}

async function exportPrivateKeyPem(key: CryptoKey): Promise<string> {
  const der = await crypto.subtle.exportKey('pkcs8', key);
  return x509.PemConverter.encode(der, 'PRIVATE KEY');
}

/** Generates a fresh CA key pair and a self-signed certificate valid for CA_VALIDITY_YEARS. */
export async function generateCa(
  now: Date = new Date()
): Promise<{ ca: CaMaterial; keyPem: string }> {
  const keys = await crypto.subtle.generateKey(EC_KEY_ALGORITHM, true, ['sign', 'verify']);
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: randomSerialNumber(),
    name: CA_SUBJECT,
    notBefore: now,
    notAfter: yearsFrom(now, CA_VALIDITY_YEARS),
    keys,
    signingAlgorithm: SIGNING_ALGORITHM,
    extensions: [
      new x509.BasicConstraintsExtension(true, undefined, true),
      new x509.KeyUsagesExtension(
        x509.KeyUsageFlags.keyCertSign |
          x509.KeyUsageFlags.cRLSign |
          x509.KeyUsageFlags.digitalSignature,
        true
      ),
      await x509.SubjectKeyIdentifierExtension.create(keys.publicKey),
    ],
  });
  const keyPem = await exportPrivateKeyPem(keys.privateKey);
  return {
    ca: { cert, certPem: cert.toString('pem'), signingKey: keys.privateKey },
    keyPem,
  };
}

/** Loads the stored CA, or generates and stores a new one when none is usable. */
export async function loadOrCreateCa(
  store: AgySettingsStore,
  now: Date = new Date()
): Promise<CaMaterial> {
  const [keyPem, certPem] = await Promise.all([
    store.get<string | null>(AGY_SETTING_KEYS.caKeyPem, null),
    store.get<string | null>(AGY_SETTING_KEYS.caCertPem, null),
  ]);
  if (keyPem && certPem) {
    try {
      const cert = new x509.X509Certificate(certPem);
      if (cert.notAfter.getTime() - now.getTime() < CA_EXPIRY_WARN_MS) {
        logger.warn(
          `Stored agy proxy CA expires ${cert.notAfter.toISOString()}; generate a new one and have clients trust it before then`
        );
      }
      return { cert, certPem, signingKey: await importPrivateKey(keyPem) };
    } catch (error) {
      logger.warn(
        `Stored agy proxy CA is unreadable; generating a new one: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
  return rotateCa(store);
}

/** Generates a new CA and replaces the stored one. Existing clients must trust the new CA. */
export async function rotateCa(
  store: AgySettingsStore,
  now: Date = new Date()
): Promise<CaMaterial> {
  const { ca, keyPem } = await generateCa(now);
  await store.set(AGY_SETTING_KEYS.caKeyPem, keyPem);
  await store.set(AGY_SETTING_KEYS.caCertPem, ca.certPem);
  return ca;
}

export async function createLeafKey(): Promise<LeafKey> {
  const keys = await crypto.subtle.generateKey(EC_KEY_ALGORITHM, true, ['sign', 'verify']);
  return { publicKey: keys.publicKey, privateKeyPem: await exportPrivateKeyPem(keys.privateKey) };
}

/** Signs a leaf certificate for `host` (DNS name or IP literal), valid for LEAF_VALIDITY_MS from `now`. */
export async function issueLeafCert(
  ca: CaMaterial,
  leafKey: LeafKey,
  host: string,
  now: Date = new Date()
): Promise<x509.X509Certificate> {
  const sanType = isIP(host) ? x509.IP : x509.DNS;
  // Backdate one minute so small clock skew between Plexus and the client doesn't reject the cert.
  const notBefore = new Date(now.getTime() - 60_000);
  const notAfter = new Date(Math.min(now.getTime() + LEAF_VALIDITY_MS, ca.cert.notAfter.getTime()));
  return x509.X509CertificateGenerator.create({
    serialNumber: randomSerialNumber(),
    subject: `CN=${host}`,
    issuer: ca.cert.subject,
    notBefore,
    notAfter,
    publicKey: leafKey.publicKey,
    signingKey: ca.signingKey,
    signingAlgorithm: SIGNING_ALGORITHM,
    extensions: [
      new x509.BasicConstraintsExtension(false, undefined, true),
      new x509.KeyUsagesExtension(
        x509.KeyUsageFlags.digitalSignature | x509.KeyUsageFlags.keyEncipherment,
        true
      ),
      new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth], false),
      new x509.SubjectAlternativeNameExtension([{ type: sanType, value: host }], false),
      await x509.SubjectKeyIdentifierExtension.create(leafKey.publicKey),
      await x509.AuthorityKeyIdentifierExtension.create(ca.cert),
    ],
  });
}

/** SHA-256 over the DER certificate, as colon-separated uppercase hex. */
export async function fingerprintSha256(cert: x509.X509Certificate): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', cert.rawData));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0').toUpperCase()).join(':');
}

export async function caInfo(cert: x509.X509Certificate): Promise<CaInfo> {
  return {
    fingerprintSha256: await fingerprintSha256(cert),
    createdAt: cert.notBefore.toISOString(),
    expiresAt: cert.notAfter.toISOString(),
  };
}
