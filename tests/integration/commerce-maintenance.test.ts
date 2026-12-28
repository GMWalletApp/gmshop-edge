import { drizzle } from "drizzle-orm/d1";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as schema from "#/db/schema";
import {
	authProviderSecretKey,
	authProviderSecretPurpose,
	authProviderSettingKeys,
	telegramBotTokenSecretPurpose,
} from "#/features/auth/provider-settings";
import { exchangeRateSyncSettingKeys } from "#/features/exchange-rates/server/sync";
import { installSystem } from "#/features/installation/server/install";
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
import { runMaintenance } from "#/server/scheduled/maintenance";
import { applyMigrations } from "./migrations";

describe("bounded commerce maintenance", () => {
	let miniflare: Miniflare;
	let database: D1Database;
	let bucket: R2Bucket;
	let runtime: RuntimeConfig;

	beforeAll(async () => {
		miniflare = new Miniflare({
			modules: true,
			script: "export default { fetch() { return new Response('ok') } }",
			d1Databases: { DB: "gmshop-edge-commerce-maintenance" },
			r2Buckets: { FILES: "gmshop-edge-commerce-maintenance-files" },
		});
		database = await miniflare.getD1Database("DB");
		bucket = (await miniflare.getR2Bucket("FILES")) as unknown as R2Bucket;
		await applyMigrations(database);
		runtime = createInitialRuntimeConfig("https://shop.example");
		await installSystem(
			drizzle(database, { schema }),
			{
				name: "Root",
				email: "root@example.com",
				password: "root-secure-password",
			},
			runtime,
		);
	});

	afterAll(async () => miniflare.dispose());

	it("re-requests deliveries that lost their queue message and leaves live ones alone", async () => {
		const now = Date.now();
		const stale = now - 11 * 60_000;
		await database.batch([
			database.prepare(
				`INSERT INTO products (id, name, product_type, status, sort_order, created_at, updated_at)
				 VALUES ('maint-product', 'Card', 'stock', 'active', 100, 1, 1)`,
			),
			database.prepare(
				`INSERT INTO product_sellable_items
				 (id, product_id, name, currency, currency_decimals, price_minor, minimum_quantity,
				  maximum_quantity, sort_order, enabled, created_at, updated_at)
				 VALUES ('maint-item', 'maint-product', 'Default', 'USD', 2, '100', 1, 1, 100, 1, 1, 1)`,
			),
			database.prepare(
				`INSERT INTO shop_orders
				 (id, order_number, idempotency_key, contact_email, normalized_contact_email, status,
				  currency, currency_decimals, subtotal_minor, discount_minor, total_minor, paid_minor,
				  version, expires_at, created_at, updated_at)
				 VALUES ('maint-order', 'ORDER-MAINT', 'maint-key', 'c@example.com', 'c@example.com',
				  'paid', 'USD', 2, '200', '0', '200', '200', 2, 9999999999999, 1, 1)`,
			),
			database.prepare(
				`INSERT INTO shop_order_items
				 (id, order_id, product_id, sellable_item_id, product_name, delivery_component_id,
				  delivery_component_type, delivery_component_version, sellable_item_name, quantity,
				  unit_price_minor, discount_minor, subtotal_minor, created_at, updated_at)
				 VALUES ('maint-item-stale', 'maint-order', 'maint-product', 'maint-item', 'Card', 'maint-item',
				  'stock', 1, 'Default', 1, '100', '0', '100', 1, 1),
				        ('maint-item-fresh', 'maint-order', 'maint-product', 'maint-item', 'Card', 'maint-item',
				  'stock', 1, 'Default', 1, '100', '0', '100', 1, 1)`,
			),
			database
				.prepare(
					`INSERT INTO delivery_records
					 (id, order_item_id, delivery_type, request_key, status, attempt_count, created_at, updated_at)
					 VALUES ('maint-delivery-stale', 'maint-item-stale', 'stock', 'initial:maint-item-stale',
					  'pending', 0, ?, ?),
					        ('maint-delivery-fresh', 'maint-item-fresh', 'stock', 'initial:maint-item-fresh',
					  'pending', 0, ?, ?)`,
				)
				.bind(stale, stale, now, now),
			database
				.prepare(
					`INSERT INTO outbox_events
					 (id, event_type, aggregate_type, aggregate_id, idempotency_key, payload, status,
					  attempt_count, published_at, created_at, updated_at)
					 VALUES ('maint-outbox-stale', 'delivery.requested', 'delivery', 'maint-delivery-stale',
					  'delivery-requested:maint-delivery-stale', '{}', 'published', 0, ?, ?, ?)`,
				)
				.bind(stale, stale, stale),
		]);
		const first = await runMaintenance(
			{ DB: database, FILES: bucket } as unknown as Env,
			"* * * * *",
			undefined,
			now,
		);
		expect(first.deliveriesReconciled).toBe(1);
		// The publisher runs before maintenance on the next tick and flips the
		// reconcile row to published; the delivery is still pending, so the same
		// window must neither re-request it nor collide on the idempotency key.
		await database
			.prepare(
				`UPDATE outbox_events SET status = 'published', published_at = ?
				 WHERE aggregate_id = 'maint-delivery-stale' AND status = 'pending'`,
			)
			.bind(now + 30_000)
			.run();
		const second = await runMaintenance(
			{ DB: database, FILES: bucket } as unknown as Env,
			"* * * * *",
			undefined,
			now + 60_000,
		);
		expect(second.deliveriesReconciled).toBe(0);
		// After a full window without progress the stale delivery is requested
		// again under a new key — and by then the once-fresh one is stale too.
		const third = await runMaintenance(
			{ DB: database, FILES: bucket } as unknown as Env,
			"* * * * *",
			undefined,
			now + 11 * 60_000,
		);
		expect(third.deliveriesReconciled).toBe(2);
		const rows = await database
			.prepare(
				`SELECT aggregate_id, status, payload FROM outbox_events
				 WHERE event_type = 'delivery.requested' AND aggregate_id = 'maint-delivery-stale'
				 ORDER BY created_at, id`,
			)
			.all<{ aggregate_id: string; status: string; payload: string }>();
		expect(rows.results.map((row) => [row.aggregate_id, row.status])).toEqual([
			["maint-delivery-stale", "published"],
			["maint-delivery-stale", "published"],
			["maint-delivery-stale", "pending"],
		]);
		expect(JSON.parse(rows.results[2]?.payload ?? "{}")).toEqual({
			deliveryId: "maint-delivery-stale",
			orderItemId: "maint-item-stale",
		});
	});

	it("removes expired Better Auth verifications without deleting live rows", async () => {
		const now = Date.now();
		await database.batch([
			database
				.prepare(
					`INSERT INTO verifications
					 (id, identifier, value, expires_at, created_at, updated_at)
					 VALUES ('expired-verification', 'telegram-mini-app:expired', 'telegram', ?, ?, ?),
					        ('live-verification', 'telegram-mini-app:live', 'telegram', ?, ?, ?)`,
				)
				.bind(now - 1, now - 10_000, now - 10_000, now + 60_000, now, now),
		]);

		const result = await runMaintenance(
			{ DB: database, FILES: bucket } as Env,
			"manual",
			undefined,
			now,
		);
		expect(result).toMatchObject({
			authVerificationsDeleted: 1,
		});
		const remaining = await database
			.prepare("SELECT group_concat(id) AS ids FROM verifications")
			.first<{ ids: string }>();
		expect(remaining?.ids).toBe("live-verification");
	});

	it("removes expired rate-limit windows without deleting live counters", async () => {
		const now = Date.now();
		await database
			.prepare(
				`INSERT INTO rate_limit_counters
				 (id, bucket_key, window_start, count, expires_at, created_at, updated_at)
				 VALUES ('expired-rate-limit', 'expired', 0, 1, ?, ?, ?),
				        ('live-rate-limit', 'live', ?, 1, ?, ?, ?)`,
			)
			.bind(now - 1, now - 10_000, now - 10_000, now, now + 60_000, now, now)
			.run();

		const result = await runMaintenance(
			{ DB: database, FILES: bucket } as Env,
			"manual",
			undefined,
			now,
		);
		expect(result.rateLimitsDeleted).toBe(1);
		const remaining = await database
			.prepare(
				"SELECT group_concat(id) AS ids FROM rate_limit_counters ORDER BY id",
			)
			.first<{ ids: string }>();
		expect(remaining?.ids).toBe("live-rate-limit");
	});

	it("progressively rewrites old envelopes after a key rotation", async () => {
		const now = Date.now();
		const encrypted = await encryptSecret(
			"provider-client-secret",
			runtime.authProviderSecret,
			authProviderSecretPurpose("github"),
		);
		await database
			.prepare(
				`INSERT INTO system_settings
				 (key, value, is_secret, created_at, updated_at)
				 VALUES (?, ?, 1, ?, ?)`,
			)
			.bind(
				authProviderSecretKey("github"),
				JSON.stringify(encrypted),
				now,
				now,
			)
			.run();
		const rotated = rotateSecretKeyring(runtime.authProviderSecret);
		await database
			.prepare(
				"UPDATE system_settings SET value = ?, updated_at = ? WHERE key = 'runtime.data_encryption_secret'",
			)
			.bind(JSON.stringify(rotated), now)
			.run();

		const result = await runMaintenance(
			{ DB: database, FILES: bucket } as Env,
			"manual",
			undefined,
			now,
		);
		expect(result.secretsReencrypted).toBeGreaterThanOrEqual(1);
		const row = await database
			.prepare("SELECT value FROM system_settings WHERE key = ?")
			.bind(authProviderSecretKey("github"))
			.first<{ value: string }>();
		const envelope = JSON.parse(row?.value ?? '""') as string;
		expect(envelope.startsWith("v1.k2.")).toBe(true);
		await expect(
			decryptSecret(envelope, rotated, authProviderSecretPurpose("github")),
		).resolves.toBe("provider-client-secret");
	});

	it("rotates stock entries, supplier API keys, web support emails, telegram bot token, and exchange rate credentials with their true purposes", async () => {
		const now = Date.now();
		const rootUser = await database
			.prepare("SELECT id FROM users ORDER BY created_at LIMIT 1")
			.first<{ id: string }>();
		expect(rootUser?.id).toBeTruthy();

		const initialKeyring = createSecretKeyring();
		const rotatedKeyring = rotateSecretKeyring(initialKeyring);

		const stockPlaintext = "STOCK-CODE-1234-ABCD";
		const supplierApiSecret = "supplier-api-secret-value";
		const supportEmail = "customer-support@example.com";
		const telegramBotToken = "test-telegram-bot-token-placeholder-not-real";
		const exchangeRateApiKey = "exchangerate-api-key-secret";

		const stockEncrypted = await encryptSecret(
			stockPlaintext,
			initialKeyring,
			"stock-entry",
		);
		const supplierKeyEncrypted = await encryptSecret(
			supplierApiSecret,
			initialKeyring,
			"supplier-api-key",
		);
		const webSupportEmailEncrypted = await encryptSecret(
			supportEmail,
			initialKeyring,
			"telegram-web-support-email",
		);
		const telegramTokenEncrypted = await encryptSecret(
			telegramBotToken,
			initialKeyring,
			telegramBotTokenSecretPurpose(),
		);
		const exchangeRateEncrypted = await encryptSecret(
			exchangeRateApiKey,
			initialKeyring,
			"exchange-rate-provider",
		);

		try {
			await database.batch([
				database
					.prepare(
						`INSERT INTO stock_entries
						 (id, sellable_item_id, content_encrypted, key_version, content_fingerprint,
						  content_mask, status, created_at, updated_at)
						 VALUES ('rot-stock-1', 'maint-item', ?, 1, 'rot-stock-fp-1', 'STOC****ABCD', 'available', ?, ?)`,
					)
					.bind(stockEncrypted, now, now),
				database
					.prepare(
						`INSERT INTO supplier_api_keys
						 (id, user_id, name, key_id, secret_encrypted, secret_revision, created_at, updated_at)
						 VALUES ('rot-supplier-key-1', ?, 'Rotation Key', 'gme_rot_key_1', ?, 1, ?, ?)`,
					)
					.bind(rootUser?.id ?? "", supplierKeyEncrypted, now, now),
				database
					.prepare(
						`INSERT INTO telegram_web_support_conversations
						 (id, support_chat_id, visitor_id, email_encrypted, email_hash,
						  session_token_hash, public_key_jwk, status, next_reply_sequence, created_at, updated_at)
						 VALUES ('rot-web-support-1', '-1001234567890', 'rot-visitor-1', ?, 'rot-email-hash-1',
						  'rot-session-hash-1', '{}', 'active', 1, ?, ?)`,
					)
					.bind(webSupportEmailEncrypted, now, now),
				database
					.prepare(
						`INSERT INTO system_settings (key, value, is_secret, created_at, updated_at)
						 VALUES (?, ?, 1, ?, ?)
						 ON CONFLICT(key) DO UPDATE SET value = excluded.value, is_secret = 1, updated_at = excluded.updated_at`,
					)
					.bind(
						authProviderSettingKeys.telegramBotToken,
						JSON.stringify(telegramTokenEncrypted),
						now,
						now,
					),
				database
					.prepare(
						`INSERT INTO system_settings (key, value, is_secret, created_at, updated_at)
						 VALUES (?, ?, 1, ?, ?)
						 ON CONFLICT(key) DO UPDATE SET value = excluded.value, is_secret = 1, updated_at = excluded.updated_at`,
					)
					.bind(
						exchangeRateSyncSettingKeys.credential,
						JSON.stringify(exchangeRateEncrypted),
						now,
						now,
					),
				database
					.prepare(
						"UPDATE system_settings SET value = ?, updated_at = ? WHERE key = 'runtime.data_encryption_secret'",
					)
					.bind(JSON.stringify(rotatedKeyring), now),
			]);

			const result = await runMaintenance(
				{ DB: database, FILES: bucket } as Env,
				"manual",
				undefined,
				now,
			);
			expect(result.secretsReencrypted).toBe(5);

			const stockRow = await database
				.prepare(
					"SELECT content_encrypted FROM stock_entries WHERE id = 'rot-stock-1'",
				)
				.first<{ content_encrypted: string }>();
			expect(stockRow?.content_encrypted.startsWith("v1.k2.")).toBe(true);
			await expect(
				decryptSecret(
					stockRow?.content_encrypted ?? "",
					rotatedKeyring,
					"stock-entry",
				),
			).resolves.toBe(stockPlaintext);

			const supplierKeyRow = await database
				.prepare(
					"SELECT secret_encrypted FROM supplier_api_keys WHERE id = 'rot-supplier-key-1'",
				)
				.first<{ secret_encrypted: string }>();
			expect(supplierKeyRow?.secret_encrypted.startsWith("v1.k2.")).toBe(true);
			await expect(
				decryptSecret(
					supplierKeyRow?.secret_encrypted ?? "",
					rotatedKeyring,
					"supplier-api-key",
				),
			).resolves.toBe(supplierApiSecret);

			const webSupportRow = await database
				.prepare(
					"SELECT email_encrypted FROM telegram_web_support_conversations WHERE id = 'rot-web-support-1'",
				)
				.first<{ email_encrypted: string }>();
			expect(webSupportRow?.email_encrypted.startsWith("v1.k2.")).toBe(true);
			await expect(
				decryptSecret(
					webSupportRow?.email_encrypted ?? "",
					rotatedKeyring,
					"telegram-web-support-email",
				),
			).resolves.toBe(supportEmail);

			const telegramTokenRow = await database
				.prepare("SELECT value FROM system_settings WHERE key = ?")
				.bind(authProviderSettingKeys.telegramBotToken)
				.first<{ value: string }>();
			const rotatedTelegramToken = JSON.parse(
				telegramTokenRow?.value ?? '""',
			) as string;
			expect(rotatedTelegramToken.startsWith("v1.k2.")).toBe(true);
			await expect(
				decryptSecret(
					rotatedTelegramToken,
					rotatedKeyring,
					telegramBotTokenSecretPurpose(),
				),
			).resolves.toBe(telegramBotToken);

			const exchangeRateRow = await database
				.prepare("SELECT value FROM system_settings WHERE key = ?")
				.bind(exchangeRateSyncSettingKeys.credential)
				.first<{ value: string }>();
			const rotatedExchangeRate = JSON.parse(
				exchangeRateRow?.value ?? '""',
			) as string;
			expect(rotatedExchangeRate.startsWith("v1.k2.")).toBe(true);
			await expect(
				decryptSecret(
					rotatedExchangeRate,
					rotatedKeyring,
					"exchange-rate-provider",
				),
			).resolves.toBe(exchangeRateApiKey);
		} finally {
			await database.batch([
				database.prepare("DELETE FROM stock_entries WHERE id = 'rot-stock-1'"),
				database.prepare(
					"DELETE FROM supplier_api_keys WHERE id = 'rot-supplier-key-1'",
				),
				database.prepare(
					"DELETE FROM telegram_web_support_conversations WHERE id = 'rot-web-support-1'",
				),
				database
					.prepare("DELETE FROM system_settings WHERE key IN (?, ?)")
					.bind(
						authProviderSettingKeys.telegramBotToken,
						exchangeRateSyncSettingKeys.credential,
					),
			]);
		}
	});

	it("skips corrupt or wrong-purpose rows without blocking remaining rows or downstream tables", async () => {
		const now = Date.now();
		const rootUser = await database
			.prepare("SELECT id FROM users ORDER BY created_at LIMIT 1")
			.first<{ id: string }>();
		expect(rootUser?.id).toBeTruthy();

		const initialKeyring = createSecretKeyring();
		const rotatedKeyring = rotateSecretKeyring(initialKeyring);

		const badStockWrongPurpose = await encryptSecret(
			"DO-NOT-LOG-BAD-STOCK-PLAINTEXT",
			initialKeyring,
			"card-secret",
		);
		const badStockCorruptEnvelope = "v1.k1.!!!corrupt-iv!!!.!!!corrupt-ct!!!";
		const validStockPlaintext = "VALID-STOCK-AFTER-BAD-ROWS";
		const validStockEncrypted = await encryptSecret(
			validStockPlaintext,
			initialKeyring,
			"stock-entry",
		);
		const supplierSecretPlaintext = "downstream-supplier-secret";
		const supplierKeyEncrypted = await encryptSecret(
			supplierSecretPlaintext,
			initialKeyring,
			"supplier-api-key",
		);
		const supportEmailPlaintext = "downstream-support@example.com";
		const supportEmailEncrypted = await encryptSecret(
			supportEmailPlaintext,
			initialKeyring,
			"telegram-web-support-email",
		);
		const badProviderEncrypted = await encryptSecret(
			"DO-NOT-LOG-BAD-PROVIDER-SECRET",
			initialKeyring,
			"wrong-provider-purpose",
		);
		const validProviderPlaintext = "valid-google-client-secret";
		const validProviderEncrypted = await encryptSecret(
			validProviderPlaintext,
			initialKeyring,
			authProviderSecretPurpose("google"),
		);
		const telegramTokenPlaintext =
			"test-telegram-token-after-bad-rows-not-real";
		const telegramTokenEncrypted = await encryptSecret(
			telegramTokenPlaintext,
			initialKeyring,
			telegramBotTokenSecretPurpose(),
		);
		const badExchangeRateEncrypted = "v1.k1.not-valid-base64.broken";

		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			await database.batch([
				database
					.prepare(
						`INSERT INTO stock_entries
						 (id, sellable_item_id, content_encrypted, key_version, content_fingerprint,
						  content_mask, status, created_at, updated_at)
						 VALUES
						  ('iso-stock-1-bad-purpose', 'maint-item', ?, 1, 'iso-fp-1', 'BAD1****MASK', 'available', ?, ?),
						  ('iso-stock-2-bad-base64', 'maint-item', ?, 1, 'iso-fp-2', 'BAD2****MASK', 'available', ?, ?),
						  ('iso-stock-3-valid', 'maint-item', ?, 1, 'iso-fp-3', 'GOOD****MASK', 'available', ?, ?)`,
					)
					.bind(
						badStockWrongPurpose,
						now,
						now,
						badStockCorruptEnvelope,
						now,
						now,
						validStockEncrypted,
						now,
						now,
					),
				database
					.prepare(
						`INSERT INTO supplier_api_keys
						 (id, user_id, name, key_id, secret_encrypted, secret_revision, created_at, updated_at)
						 VALUES ('iso-supplier-key-1', ?, 'Isolation Key', 'gme_iso_key_1', ?, 1, ?, ?)`,
					)
					.bind(rootUser?.id ?? "", supplierKeyEncrypted, now, now),
				database
					.prepare(
						`INSERT INTO telegram_web_support_conversations
						 (id, support_chat_id, visitor_id, email_encrypted, email_hash,
						  session_token_hash, public_key_jwk, status, next_reply_sequence, created_at, updated_at)
						 VALUES ('iso-web-support-1', '-1001234567891', 'iso-visitor-1', ?, 'iso-email-hash-1',
						  'iso-session-hash-1', '{}', 'active', 1, ?, ?)`,
					)
					.bind(supportEmailEncrypted, now, now),
				database
					.prepare(
						`INSERT INTO system_settings (key, value, is_secret, created_at, updated_at)
						 VALUES (?, ?, 1, ?, ?), (?, ?, 1, ?, ?), (?, ?, 1, ?, ?), (?, ?, 1, ?, ?)
						 ON CONFLICT(key) DO UPDATE SET value = excluded.value, is_secret = 1, updated_at = excluded.updated_at`,
					)
					.bind(
						authProviderSecretKey("broken"),
						JSON.stringify(badProviderEncrypted),
						now,
						now,
						authProviderSecretKey("google"),
						JSON.stringify(validProviderEncrypted),
						now,
						now,
						authProviderSettingKeys.telegramBotToken,
						JSON.stringify(telegramTokenEncrypted),
						now,
						now,
						exchangeRateSyncSettingKeys.credential,
						JSON.stringify(badExchangeRateEncrypted),
						now,
						now,
					),
				database
					.prepare(
						"UPDATE system_settings SET value = ?, updated_at = ? WHERE key = 'runtime.data_encryption_secret'",
					)
					.bind(JSON.stringify(rotatedKeyring), now),
			]);

			const result = await runMaintenance(
				{ DB: database, FILES: bucket } as Env,
				"manual",
				undefined,
				now,
			);
			expect(result.secretsReencrypted).toBe(5);

			const stockRows = await database
				.prepare(
					"SELECT id, content_encrypted FROM stock_entries WHERE id LIKE 'iso-stock-%' ORDER BY id",
				)
				.all<{ id: string; content_encrypted: string }>();
			const stockById = new Map(
				stockRows.results.map((row) => [row.id, row.content_encrypted]),
			);
			expect(stockById.get("iso-stock-1-bad-purpose")).toBe(
				badStockWrongPurpose,
			);
			expect(stockById.get("iso-stock-2-bad-base64")).toBe(
				badStockCorruptEnvelope,
			);
			const rotatedStock = stockById.get("iso-stock-3-valid") ?? "";
			expect(rotatedStock.startsWith("v1.k2.")).toBe(true);
			await expect(
				decryptSecret(rotatedStock, rotatedKeyring, "stock-entry"),
			).resolves.toBe(validStockPlaintext);

			const supplierRow = await database
				.prepare(
					"SELECT secret_encrypted FROM supplier_api_keys WHERE id = 'iso-supplier-key-1'",
				)
				.first<{ secret_encrypted: string }>();
			expect(supplierRow?.secret_encrypted.startsWith("v1.k2.")).toBe(true);
			await expect(
				decryptSecret(
					supplierRow?.secret_encrypted ?? "",
					rotatedKeyring,
					"supplier-api-key",
				),
			).resolves.toBe(supplierSecretPlaintext);

			const webSupportRow = await database
				.prepare(
					"SELECT email_encrypted FROM telegram_web_support_conversations WHERE id = 'iso-web-support-1'",
				)
				.first<{ email_encrypted: string }>();
			expect(webSupportRow?.email_encrypted.startsWith("v1.k2.")).toBe(true);
			await expect(
				decryptSecret(
					webSupportRow?.email_encrypted ?? "",
					rotatedKeyring,
					"telegram-web-support-email",
				),
			).resolves.toBe(supportEmailPlaintext);

			const settingRows = await database
				.prepare(
					"SELECT key, value FROM system_settings WHERE key IN (?, ?, ?, ?)",
				)
				.bind(
					authProviderSecretKey("broken"),
					authProviderSecretKey("google"),
					authProviderSettingKeys.telegramBotToken,
					exchangeRateSyncSettingKeys.credential,
				)
				.all<{ key: string; value: string }>();
			const settingByKey = new Map(
				settingRows.results.map((row) => [
					row.key,
					JSON.parse(row.value) as string,
				]),
			);
			expect(settingByKey.get(authProviderSecretKey("broken"))).toBe(
				badProviderEncrypted,
			);
			expect(settingByKey.get(exchangeRateSyncSettingKeys.credential)).toBe(
				badExchangeRateEncrypted,
			);

			const rotatedGoogle =
				settingByKey.get(authProviderSecretKey("google")) ?? "";
			expect(rotatedGoogle.startsWith("v1.k2.")).toBe(true);
			await expect(
				decryptSecret(
					rotatedGoogle,
					rotatedKeyring,
					authProviderSecretPurpose("google"),
				),
			).resolves.toBe(validProviderPlaintext);

			const rotatedTelegram =
				settingByKey.get(authProviderSettingKeys.telegramBotToken) ?? "";
			expect(rotatedTelegram.startsWith("v1.k2.")).toBe(true);
			await expect(
				decryptSecret(
					rotatedTelegram,
					rotatedKeyring,
					telegramBotTokenSecretPurpose(),
				),
			).resolves.toBe(telegramTokenPlaintext);

			const warnLogs = warnSpy.mock.calls.flat().join("\n");
			expect(warnLogs).toContain("secret_rotation_skipped");
			expect(warnLogs).not.toContain("DO-NOT-LOG-BAD-STOCK-PLAINTEXT");
			expect(warnLogs).not.toContain("DO-NOT-LOG-BAD-PROVIDER-SECRET");
			expect(warnLogs).not.toContain(badStockWrongPurpose);
			expect(warnLogs).not.toContain(badStockCorruptEnvelope);
			expect(warnLogs).not.toContain(badProviderEncrypted);
			expect(warnLogs).not.toContain(badExchangeRateEncrypted);
		} finally {
			warnSpy.mockRestore();
			await database.batch([
				database.prepare(
					"DELETE FROM stock_entries WHERE id LIKE 'iso-stock-%'",
				),
				database.prepare(
					"DELETE FROM supplier_api_keys WHERE id = 'iso-supplier-key-1'",
				),
				database.prepare(
					"DELETE FROM telegram_web_support_conversations WHERE id = 'iso-web-support-1'",
				),
				database
					.prepare("DELETE FROM system_settings WHERE key IN (?, ?, ?, ?)")
					.bind(
						authProviderSecretKey("broken"),
						authProviderSecretKey("google"),
						authProviderSettingKeys.telegramBotToken,
						exchangeRateSyncSettingKeys.credential,
					),
			]);
		}
	});
});
