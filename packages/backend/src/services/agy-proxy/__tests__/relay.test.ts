import { describe, expect, test } from 'bun:test';

import {
  buildClientAllowList,
  isClientAllowed,
  isRelayDestinationAllowed,
  parseClientRange,
  resolveRelayTargets,
} from '../relay';

describe('parseClientRange', () => {
  test('accepts single addresses and CIDR ranges of both families', () => {
    expect(parseClientRange('192.168.1.5')).toEqual({
      address: '192.168.1.5',
      prefix: 32,
      family: 'ipv4',
    });
    expect(parseClientRange(' 10.0.0.0/8 ')).toEqual({
      address: '10.0.0.0',
      prefix: 8,
      family: 'ipv4',
    });
    expect(parseClientRange('::1')).toEqual({ address: '::1', prefix: 128, family: 'ipv6' });
    expect(parseClientRange('fd00::/8')).toEqual({ address: 'fd00::', prefix: 8, family: 'ipv6' });
  });

  test.each([
    '',
    'garbage',
    '10.0.0.0/33',
    '::/129',
    '10.0.0.0/8/8',
    '10.0.0.0/',
    '10.0.0.0/x',
    '10.0.0.0/-1',
    'fe80::1%eth0',
  ])('rejects %p', (text) => {
    expect(parseClientRange(text)).toBeNull();
  });
});

describe('client allow list', () => {
  test('matches addresses inside a range, including IPv4-mapped IPv6 clients', () => {
    const list = buildClientAllowList(['192.168.1.0/24', '10.0.0.7', 'fd00::/8']);

    expect(isClientAllowed(list, '192.168.1.200')).toBe(true);
    expect(isClientAllowed(list, '::ffff:192.168.1.200')).toBe(true);
    expect(isClientAllowed(list, '10.0.0.7')).toBe(true);
    expect(isClientAllowed(list, 'fd12::1')).toBe(true);
    expect(isClientAllowed(list, '10.0.0.8')).toBe(false);
    expect(isClientAllowed(list, '192.168.2.1')).toBe(false);
    expect(isClientAllowed(list, 'fe80::1')).toBe(false);
  });

  test('an empty list, malformed entries and malformed clients match nothing', () => {
    expect(isClientAllowed(buildClientAllowList([]), '10.0.0.1')).toBe(false);
    expect(isClientAllowed(buildClientAllowList(['junk', '10.0.0.0/99']), '10.0.0.1')).toBe(false);
    expect(isClientAllowed(buildClientAllowList(['0.0.0.0/0']), '')).toBe(false);
  });
});

describe('isRelayDestinationAllowed', () => {
  test.each([
    '127.0.0.1',
    '::1',
    '10.0.0.1',
    '172.16.5.5',
    '192.168.0.1',
    '100.64.0.1',
    '100.100.100.201',
    'fd00:ec2::1',
    'fd00::1',
    '8.8.8.8',
    '2606:4700::1111',
    '::ffff:10.0.0.1',
  ])('allows loopback, private and public address %s', (ip) => {
    expect(isRelayDestinationAllowed(ip)).toBe(true);
  });

  test.each([
    '169.254.169.254',
    '169.254.0.1',
    '0.0.0.0',
    '0.1.2.3',
    '224.0.0.1',
    '239.255.255.250',
    '240.0.0.1',
    '255.255.255.255',
    '::',
    'fe80::1',
    'febf::1',
    'ff02::1',
    '::ffff:169.254.169.254',
    '::ffff:a9fe:a9fe',
    'fd00:ec2::254',
    'fd00:ec2:0:0:0:0:0:254',
    '100.100.100.200',
    '::ffff:100.100.100.200',
    '192.0.0.192',
  ])('blocks link-local, unspecified, multicast and reserved address %s', (ip) => {
    expect(isRelayDestinationAllowed(ip)).toBe(false);
  });
});

describe('resolveRelayTargets', () => {
  test('keeps only allowed addresses of a resolved name', async () => {
    const targets = await resolveRelayTargets('mixed.test', async () => [
      '169.254.169.254',
      '10.0.0.5',
      '::ffff:169.254.169.254',
    ]);
    expect(targets).toEqual(['10.0.0.5']);
  });

  test('IP literals need no resolver and are screened the same way', async () => {
    expect(await resolveRelayTargets('10.1.2.3')).toEqual(['10.1.2.3']);
    expect(await resolveRelayTargets('169.254.169.254')).toEqual([]);
  });
});
