import { describe, expect, it, vi } from "vitest";
import {
	authProviderSettingKeys,
	telegramBotTokenSecretPurpose,
} from "#/features/auth/provider-settings";
import {
	createSecretKeyring,
	decryptSecret,
	encryptSecret,
	rotateSecretKeyring,
} from "#/lib/secrets";
import {
	createInitialRuntimeConfig,
	type RuntimeConfig,
} from "#/server/runtime-config";
import { progressivelyReencryptSecrets } from "#/server/scheduled/secret-rotation";

function runtimeWithKeyring(keyring: string): RuntimeConfig {
	return {
		...createInitialRuntimeConfig("https://shop.example"),
		dataEncryptionSecret: keyring,
		authProviderSecret: keyring,
		commerceSecret: keyring,
		integrationConfigSecret: keyring,
	};
}

describe("progressivelyReencryptSecrets unit isolation", () => {
	it("skips corrupt entries inside JSON secret maps while re-encrypting valid entries in the same row", async () => {
		const initialKeyring = createSecretKeyring();
		const rotatedKeyring = rotateSecretKeyring(initialKeyring);
		const validEnvelope = await encryptSecret(
			"order-secret-ok",
			initialKeyring,
			"order-input",
		);
		const badEnvelope = await encryptSecret(
			"DO-NOT-LOG-BAD-MAP-SECRET",
			initialKeyring,
			"wrong-purpose",
		);

		const updates: Array<{ sql: string; args: unknown[] }> = [];
		const db = {
			prepare(sql: string) {
				let bound: unknown[] = [];
				const statement = {
					bind(...args: unknown[]) {
						bound = args;
						return statement;
					},
					async first() {
						return null;
					},
					async all() {
						if (sql.includes("FROM shop_order_items")) {
							return {
								results: [
									{
										id: "order-item-1",
										values_json: JSON.stringify({
											badField: { envelope: badEnvelope, keyVersion: 1 },
											goodField: { envelope: validEnvelope, keyVersion: 1 },
										}),
									},
								],
							};
						}
						return { results: [] };
					},
					async run() {
						return { meta: { changes: 0 } };
					},
					sql,
					get args() {
						return bound;
					},
				};
				return statement;
			},
			async batch(statements: Array<{ sql: string; args: unknown[] }>) {
				for (const stmt of statements)
					updates.push({ sql: stmt.sql, args: stmt.args });
				return statements.map(() => ({ meta: { changes: 1 } }));
			},
		} as unknown as D1Database;

		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const count = await progressivelyReencryptSecrets(
				db,
				runtimeWithKeyring(rotatedKeyring),
				10,
			);
			expect(count).toBe(1);
			expect(updates).toHaveLength(1);
			const updatedMap = JSON.parse(String(updates[0]?.args[0])) as Record<
				string,
				{ envelope: string; keyVersion: number }
			>;
			expect(updatedMap.badField?.envelope).toBe(badEnvelope);
			expect(updatedMap.goodField?.envelope.startsWith("v1.k2.")).toBe(true);
			await expect(
				decryptSecret(
					updatedMap.goodField?.envelope ?? "",
					rotatedKeyring,
					"order-input",
				),
			).resolves.toBe("order-secret-ok");
			const warnLogs = warnSpy.mock.calls.flat().join("\n");
			expect(warnLogs).not.toContain("DO-NOT-LOG-BAD-MAP-SECRET");
			expect(warnLogs).not.toContain(badEnvelope);
		} finally {
			warnSpy.mockRestore();
		}
	});

	it("propagates database write failures instead of swallowing them", async () => {
		const initialKeyring = createSecretKeyring();
		const rotatedKeyring = rotateSecretKeyring(initialKeyring);
		const telegramEncrypted = await encryptSecret(
			"test-telegram-token-db-error-not-real",
			initialKeyring,
			telegramBotTokenSecretPurpose(),
		);

		const db = {
			prepare(sql: string) {
				let bound: unknown[] = [];
				const statement = {
					bind(...args: unknown[]) {
						bound = args;
						return statement;
					},
					async first() {
						if (
							sql.includes("FROM system_settings") &&
							bound[0] === authProviderSettingKeys.telegramBotToken
						) {
							return {
								key: authProviderSettingKeys.telegramBotToken,
								value: JSON.stringify(telegramEncrypted),
							};
						}
						return null;
					},
					async all() {
						return { results: [] };
					},
					async run() {
						return { meta: { changes: 0 } };
					},
				};
				return statement;
			},
			async batch() {
				throw new Error("D1 write failed");
			},
		} as unknown as D1Database;

		await expect(
			progressivelyReencryptSecrets(db, runtimeWithKeyring(rotatedKeyring), 10),
		).rejects.toThrow("D1 write failed");
	});
});
