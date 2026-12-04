import { generateKeyPairSync, randomBytes, sign } from "node:crypto";

// A throwaway self-signed certificate for localhost / 127.0.0.1, built with a
// tiny DER encoder so the HTTPS tests need no `openssl` binary.

function length(size: number): Buffer {
	if (size < 0x80) return Buffer.from([size]);
	const bytes: number[] = [];
	for (let rest = size; rest; rest >>= 8) bytes.unshift(rest & 0xff);
	return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag: number, ...content: Buffer[]): Buffer {
	const body = Buffer.concat(content);
	return Buffer.concat([Buffer.from([tag]), length(body.length), body]);
}

const sequence = (...content: Buffer[]) => tlv(0x30, ...content);

function oid(dotted: string): Buffer {
	const [first = 0, second = 0, ...rest] = dotted.split(".").map(Number);
	const bytes = [40 * first + second];
	for (const arc of rest) {
		const chunk: number[] = [];
		let value = arc;
		do {
			chunk.unshift(value & 0x7f);
			value >>= 7;
		} while (value);
		for (let index = 0; index < chunk.length - 1; index += 1) chunk[index]! |= 0x80;
		bytes.push(...chunk);
	}
	return tlv(0x06, Buffer.from(bytes));
}

function utcTime(date: Date): Buffer {
	const digits = date.toISOString().replace(/[-:T]/g, "").slice(2, 14);
	return tlv(0x17, Buffer.from(`${digits}Z`));
}

export function selfSignedCertificate(): { cert: string; key: string } {
	const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
	const ecdsaWithSha256 = sequence(oid("1.2.840.10045.4.3.2"));
	const name = sequence(tlv(0x31, sequence(oid("2.5.4.3"), tlv(0x0c, Buffer.from("localhost")))));
	const serial = randomBytes(8);
	serial[0] = (serial[0]! & 0x7f) | 0x01;
	const now = Date.now();
	const subjectAltName = sequence(
		oid("2.5.29.17"),
		tlv(
			0x04,
			sequence(tlv(0x82, Buffer.from("localhost")), tlv(0x87, Buffer.from([127, 0, 0, 1]))),
		),
	);
	const tbs = sequence(
		tlv(0xa0, tlv(0x02, Buffer.from([2]))),
		tlv(0x02, serial),
		ecdsaWithSha256,
		name,
		sequence(utcTime(new Date(now - 60_000)), utcTime(new Date(now + 86_400_000))),
		name,
		publicKey.export({ type: "spki", format: "der" }),
		tlv(0xa3, sequence(subjectAltName)),
	);
	const signature = sign("sha256", tbs, { key: privateKey, dsaEncoding: "der" });
	const der = sequence(tbs, ecdsaWithSha256, tlv(0x03, Buffer.from([0]), signature));
	const base64 = der.toString("base64").replace(/.{64}/g, "$&\n");
	return {
		cert: `-----BEGIN CERTIFICATE-----\n${base64.trimEnd()}\n-----END CERTIFICATE-----\n`,
		key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
	};
}
