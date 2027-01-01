import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { recordFact, RETENTION_DAYS, sweepFacts } from '@/lib/artifact-analytics/facts';
import { artifactEventSchema } from '@/lib/artifact-analytics/events';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
run('Discover counts on the migrated artifact facts table', () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const artifactId = randomUUID();
  const maker = randomUUID();
  const now = Date.now();
  const base = { name: 'discover_activity', artifactId, version: 2 } as const;
  const actions = async () => (await pool.query(
    'SELECT action, version, user_id, verified_rendered_at, source_version FROM artifact_facts WHERE artifact_id=$1 ORDER BY action',
    [artifactId],
  )).rows;
  afterAll(async () => {
    await pool.query('DELETE FROM artifact_facts WHERE artifact_id=$1', [artifactId]);
    await pool.end();
  });
  it('keeps actions apart, and an impression or selection never counts as a render', async () => {
    for (const kind of ['artifact', 'brick_template'] as const) {
      for (const action of ['star', 'made', 'impression', 'open'] as const) {
        const person = action === 'impression' || action === 'open' ? null : maker;
        await recordFact({ ...base, kind, action }, person, now, pool);
      }
    }
    await recordFact({ ...base, name: 'artifact_copy_completed', sourceId: randomUUID(), source_version: 1 }, maker, now, pool);
    await recordFact({ ...base, action: 'star', kind: 'artifact' }, null, now, pool);
    const rows = await actions();
    expect(rows.map(r => r.action)).toEqual(['copy', 'discover_open', 'impression', 'star', 'template_impression', 'template_open', 'template_star', 'template_use']);
    expect(rows.every(r => r.verified_rendered_at === null && r.version === 2)).toBe(true);
    expect(rows.filter(r => r.user_id === maker).map(r => r.action)).toEqual(['copy', 'star', 'template_star', 'template_use']);
    expect(rows[0].source_version).toBe(1);
  });
  it('accepts only the fixed event fields and actions for export', () => {
    const input = { ...base, action: 'open', kind: 'artifact' };
    expect(artifactEventSchema.parse({ ...input, title: 'Meetup', text: 'note', search: 'arcade', maker: 'Sara' })).toEqual(input);
    expect(artifactEventSchema.safeParse({ ...input, action: 'play' }).success).toBe(false);
  });
  it('sweeps every old opening and impression, including the new Discover ones, and keeps the rest', async () => {
    const old = randomUUID();
    const ago = new Date(Date.now() - (RETENTION_DAYS + 5) * 86_400_000);
    const gone = ['open', 'impression', 'template_impression', 'discover_open', 'template_open'];
    const kept = ['star', 'template_star', 'template_use', 'copy', 'publish'];
    try {
      for (const action of [...gone, ...kept]) {
        const opening = action === 'open';
        await pool.query(
          'INSERT INTO artifact_facts (id, action, artifact_id, version, occurred_at, surface, viewer) VALUES ($1, $2, $3, 1, $4, $5, $6)',
          [randomUUID(), action, old, ago, opening ? 'game' : null, opening ? 'guest' : null],
        );
      }
      // A recent row of each kind is never touched.
      await pool.query("INSERT INTO artifact_facts (id, action, artifact_id, version, occurred_at) VALUES ($1, 'impression', $2, 1, now())", [randomUUID(), old]);
      await sweepFacts();
      const left = (await pool.query('SELECT action FROM artifact_facts WHERE artifact_id = $1 ORDER BY action', [old])).rows;
      expect(left.map((row) => row.action)).toEqual([...kept, 'impression'].sort());
    } finally {
      await pool.query('DELETE FROM artifact_facts WHERE artifact_id = $1', [old]);
    }
  });
});
