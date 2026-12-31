import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';

const db = new PGlite();
try {
  await db.exec('CREATE TABLE bot_files (id TEXT PRIMARY KEY, owner_id TEXT, bucket TEXT, file_id TEXT, url TEXT, sha256 TEXT)');
  const apply = (name) => db.exec(readFileSync(new URL(`../../prisma/migrations/${name}/migration.sql`, import.meta.url), 'utf8'));
  await apply('20261230211000_file_previews');
  // Written between the two migrations: the copy was there first, so only the second one marks it
  await db.exec(`INSERT INTO bot_files(id,owner_id,bucket,file_id) VALUES ('before','u','bucket','9');
    INSERT INTO bot_files(id,owner_id,bucket,file_id,from_encrypted_chat) VALUES ('later','u','bucket','9',true);`);
  await apply('20261230213000_file_origin_copies');
  await db.exec(`
    INSERT INTO bot_files(id,owner_id,bucket,file_id,sha256,from_encrypted_chat) VALUES ('a','u','bucket','1','key',true);
    INSERT INTO bot_files(id,owner_id,bucket,file_id) VALUES ('copy','u','bucket','1'),('new','u','bucket','2'),('different','v','bucket','1');
    UPDATE bot_files SET from_encrypted_chat=false,bucket='moved' WHERE id='copy';
    UPDATE bot_files SET sha256='key' WHERE id='new';
  `);
  const { rows } = await db.query('SELECT id,from_encrypted_chat FROM bot_files ORDER BY id');
  console.log(JSON.stringify(rows));
} finally {
  await db.close();
}
