import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CryptoUtil, GENESIS_HASH } from "../../src/core/CryptoUtil.js";
import { StateReplayDecryptError } from "../../src/core/errors.js";

describe("CryptoUtil", () => {
  const salt = randomBytes(16);
  const key = CryptoUtil.resolveKey("correct horse battery staple", salt);

  it("produces a different iv AND data for two encryptions of identical plaintext", () => {
    const a = CryptoUtil.encrypt("transfer-001", key);
    const b = CryptoUtil.encrypt("transfer-001", key);
    expect(a.iv).not.toBe(b.iv);
    expect(a.data).not.toBe(b.data);
  });

  it("round-trips: decrypt(encrypt(p, k), k) === p", () => {
    const plaintext = JSON.stringify({
      step: "CEX_WITHDRAWAL",
      status: "SUCCESS",
      data: { txHash: "0xabc" },
    });
    const blob = CryptoUtil.encrypt(plaintext, key);
    expect(CryptoUtil.decrypt(blob, key)).toBe(plaintext);
  });

  it("throws StateReplayDecryptError when decrypting with the wrong key", () => {
    const blob = CryptoUtil.encrypt("secret", key);
    const wrongKey = CryptoUtil.resolveKey("a different passphrase", salt);
    expect(() => CryptoUtil.decrypt(blob, wrongKey)).toThrow(StateReplayDecryptError);
  });

  it("throws StateReplayDecryptError when the auth tag is tampered with", () => {
    const blob = CryptoUtil.encrypt("secret", key);
    const tampered = { ...blob, data: Buffer.from("garbage").toString("base64") };
    expect(() => CryptoUtil.decrypt(tampered, key)).toThrow(StateReplayDecryptError);
  });

  describe("resolveKey", () => {
    it("is deterministic for the same (secret, salt) and yields 32 bytes", () => {
      const k1 = CryptoUtil.resolveKey("passphrase", salt);
      const k2 = CryptoUtil.resolveKey("passphrase", salt);
      expect(k1).toHaveLength(32);
      expect(k1.equals(k2)).toBe(true);
    });

    it("derives different keys for different salts", () => {
      const k1 = CryptoUtil.resolveKey("passphrase", randomBytes(16));
      const k2 = CryptoUtil.resolveKey("passphrase", randomBytes(16));
      expect(k1.equals(k2)).toBe(false);
    });

    it("uses a 32-byte Buffer secret directly", () => {
      const raw = randomBytes(32);
      expect(CryptoUtil.resolveKey(raw, salt).equals(raw)).toBe(true);
    });
  });

  describe("integrity chain helpers", () => {
    it("deriveChainKey is deterministic, 32 bytes, and distinct from the AES key", () => {
      const c1 = CryptoUtil.deriveChainKey(key);
      const c2 = CryptoUtil.deriveChainKey(key);
      expect(c1).toHaveLength(32);
      expect(c1.equals(c2)).toBe(true);
      expect(c1.equals(key)).toBe(false);
    });

    it("chainHash produces different digests with and without chainKey and binds prevHash, seq, and line", () => {
      const chainKey = CryptoUtil.deriveChainKey(key);
      const plain = CryptoUtil.chainHash(GENESIS_HASH, 1, '{"id":"a"}');
      const keyed = CryptoUtil.chainHash(GENESIS_HASH, 1, '{"id":"a"}', chainKey);
      expect(plain).toMatch(/^[0-9a-f]{64}$/);
      expect(keyed).toMatch(/^[0-9a-f]{64}$/);
      expect(plain).not.toBe(keyed);
      expect(CryptoUtil.chainHash(plain, 2, '{"id":"a"}')).not.toBe(plain);
      expect(CryptoUtil.chainHash(GENESIS_HASH, 2, '{"id":"a"}')).not.toBe(plain);
      expect(CryptoUtil.chainHash(GENESIS_HASH, 1, '{"id":"b"}')).not.toBe(plain);
      const otherChainKey = CryptoUtil.deriveChainKey(CryptoUtil.resolveKey("other", salt));
      expect(CryptoUtil.chainHash(GENESIS_HASH, 1, '{"id":"a"}', otherChainKey)).not.toBe(keyed);
    });

    it("verifyChainHash checks exact 64-char hex digests", () => {
      const digest = CryptoUtil.chainHash(GENESIS_HASH, 1, '{"id":"a"}');
      expect(CryptoUtil.verifyChainHash(digest, digest)).toBe(true);
      expect(CryptoUtil.verifyChainHash(digest, "0".repeat(64))).toBe(false);
      expect(CryptoUtil.verifyChainHash(digest, digest.slice(0, 63))).toBe(false);
      expect(CryptoUtil.verifyChainHash(digest, "Z".repeat(64))).toBe(false);
      expect(CryptoUtil.verifyChainHash(digest, undefined)).toBe(false);
      expect(CryptoUtil.verifyChainHash(digest, 123)).toBe(false);
    });
  });
});
