import { createDecipheriv } from "node:crypto";

/**
 * 用 AES-128-ECB 解密知音楼加密字段（senderId / conversationId / msgId / file content 等）。
 * 密钥为 appKey UTF-8 字节，不足 16 字节右填 0x00，超过 16 字节截断前 16 字节。
 * Protocol facts ported from @xes/yach 2.0.0 (src/aes.ts).
 */
export function aesDecrypt(encBase64: string, appKey: string): string {
  const keyBuf = Buffer.alloc(16, 0);
  Buffer.from(appKey, "utf-8").copy(keyBuf, 0, 0, 16);

  const encBuf = Buffer.from(encBase64, "base64");
  if (encBuf.length === 0 || encBuf.length % 16 !== 0) {
    throw new Error("知音楼密文长度无效（非 16 字节整数倍）");
  }

  const decipher = createDecipheriv("aes-128-ecb", keyBuf, null);
  decipher.setAutoPadding(false);
  const decrypted = Buffer.concat([decipher.update(encBuf), decipher.final()]);

  const padLen = decrypted[decrypted.length - 1] ?? 0;
  if (padLen < 1 || padLen > 16 || padLen > decrypted.length) {
    throw new Error("知音楼密文 PKCS7 填充无效");
  }
  return decrypted.subarray(0, decrypted.length - padLen).toString("utf-8");
}
