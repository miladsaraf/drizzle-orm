import Database from 'better-sqlite3';
import { describe, expect, test } from 'vitest';
import { runSyncProgram } from '~/runtime/sync';
import type { SQL } from '~/sql/sql';
import { SQLiteDialect } from '~/sqlite-core/dialect';
import { migrate } from '~/up-migrations/sqlite-program';
import type { MigrationMeta, MigrationRunner } from '~/up-migrations/utils';

/** Runs the migrator program exactly the way the public sqlite session does */
const migrateSync = (
	db: Database.Database,
	migrations: MigrationMeta[],
	config?: { init?: boolean },
) => runSyncProgram(() => migrate(migrations, makeRunner(db), config));

function makeRunner(db: Database.Database): MigrationRunner {
	const dialect = new SQLiteDialect();
	const run = (query: SQL) => {
		const { sql: text, params } = dialect.sqlToQuery(query);
		return db.prepare(text).run(...(params as string[]));
	};
	return {
		execute: (query) => void run(query),
		objects: (query) =>
			db.prepare(dialect.sqlToQuery(query).sql).all(...(dialect.sqlToQuery(query).params as string[])),
		atomically: (statements) => {
			db.exec('BEGIN');
			try {
				for (const statement of statements) run(statement);
				db.exec('COMMIT');
			} catch (e) {
				try {
					db.exec('ROLLBACK');
				} catch {
					// original error takes priority
				}
				throw e;
			}
		},
	};
}

const meta = (name: string, hash: string): MigrationMeta => ({
	sql: [`CREATE TABLE ${name} (id INT);`],
	bps: true,
	folderMillis: 1767225601000,
	hash,
	name,
});

describe('migrate(init): rejected init leaves the database unmutated', () => {
	test('fresh db + more than one local migration: returns localMigrations without creating the migrations table', () => {
		const db = new Database(':memory:');
		const result = migrateSync(db, [meta('20260101000001_a', 'hash_a'), meta('20260101000002_b', 'hash_b')], {
			init: true,
		});

		expect(result).toStrictEqual({ exitCode: 'localMigrations' });
		const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all();
		expect(tables).toStrictEqual([]);
	});

	test('existing v0 table with rows: returns databaseMigrations without running upToV1', () => {
		const db = new Database(':memory:');
		db.exec(`CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash text NOT NULL, created_at numeric)`);
		db.prepare(`INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)`).run('hash_a', 1767225601000);

		const result = migrateSync(db, [meta('20260101000001_a', 'hash_a')], { init: true });

		expect(result).toStrictEqual({ exitCode: 'databaseMigrations' });
		const columns = db.prepare(`SELECT name FROM pragma_table_info('__drizzle_migrations')`).all().map((c) => c.name);
		expect(columns).toStrictEqual(['id', 'hash', 'created_at']);
	});

	test('existing v0 table with unmatched rows: returns databaseMigrations instead of crashing inside upToV1', () => {
		const db = new Database(':memory:');
		db.exec(`CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash text NOT NULL, created_at numeric)`);
		db.prepare(`INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)`).run('from-old-kit', 1767225601000);

		const result = migrateSync(db, [meta('20260101000001_a', 'hash_a')], { init: true });

		expect(result).toStrictEqual({ exitCode: 'databaseMigrations' });
		const columns = db.prepare(`SELECT name FROM pragma_table_info('__drizzle_migrations')`).all().map((c) => c.name);
		expect(columns).toStrictEqual(['id', 'hash', 'created_at']);
	});

	test('empty local migrations: returns without touching the database', () => {
		const db = new Database(':memory:');

		const result = migrateSync(db, [], { init: true });

		expect(result).toStrictEqual(undefined);
		const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all();
		expect(tables).toStrictEqual([]);
	});
});

describe('migrate(init): allowed init still works', () => {
	test('fresh db + one local migration: creates the table and records the migration', () => {
		const db = new Database(':memory:');

		const result = migrateSync(db, [meta('20260101000001_a', 'hash_a')], { init: true });

		expect(result).toStrictEqual(undefined);
		const rows = db.prepare(`SELECT hash, created_at, name FROM __drizzle_migrations`).all();
		expect(rows.length).toStrictEqual(1);
		expect(rows[0]).toMatchObject({ hash: 'hash_a', name: '20260101000001_a' });
	});

	test('existing v0 empty table: upgrades the table to v1 and records the migration', () => {
		const db = new Database(':memory:');
		db.exec(`CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash text NOT NULL, created_at numeric)`);

		const result = migrateSync(db, [meta('20260101000001_a', 'hash_a')], { init: true });

		expect(result).toStrictEqual(undefined);
		const columns = db.prepare(`SELECT name FROM pragma_table_info('__drizzle_migrations')`).all().map((c) => c.name);
		expect(columns).toStrictEqual(['id', 'hash', 'created_at', 'name', 'applied_at']);
		expect(db.prepare(`SELECT hash FROM __drizzle_migrations`).all().length).toStrictEqual(1);
	});
});

describe('migrate without init is unchanged', () => {
	test('applies all local migrations to a fresh db', () => {
		const db = new Database(':memory:');

		const result = migrateSync(db, [
			{ ...meta('20260101000001_a', 'hash_a'), sql: ['CREATE TABLE users_a (id INT);'] },
			{ ...meta('20260101000002_b', 'hash_b'), sql: ['CREATE TABLE users_b (id INT);'] },
		]);

		expect(result).toStrictEqual(undefined);
		expect(db.prepare(`SELECT COUNT(*) AS count FROM __drizzle_migrations`).get()).toStrictEqual({ count: 2 });
	});
});
