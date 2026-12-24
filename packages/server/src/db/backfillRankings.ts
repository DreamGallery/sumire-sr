import '@sumire-sr/protocol/gen/registry.ts';
import { decodeMessage, Reader } from '@sumire-sr/protocol/runtime/proto.ts';
import { and, asc, gt, inArray, isNull, sql } from 'drizzle-orm';
import { decodeJsonSingletonBlob, fieldSpecs } from '../services/playerState.ts';
import { FAN_EVENT_RANKINGS, rankedKinds, rankingProjection } from '../services/rankingProjection.ts';
import { client, db } from './client.ts';
import { playerEntities as entities } from './schema.ts';

// Resume interrupted upgrades without decoding the same accounts on every
// server boot. A concurrent write supplies its own projection and wins.
async function backfill() {
  const shapes = new Map(fieldSpecs().map(spec => [spec.field, spec.shape]));
  let cursor: string | undefined;
  for (;;) {
    const rows = await db.select({ id: entities.id, kind: entities.kind, blob: entities.blob })
      .from(entities).where(and(isNull(entities.ranking), inArray(entities.kind, rankedKinds),
        cursor === undefined ? undefined : gt(entities.id, cursor)))
      .orderBy(asc(entities.id)).limit(500);
    if (!rows.length) return;
    const updates = rows.map(({ id, kind, blob }) => {
      const value = kind === FAN_EVENT_RANKINGS ? decodeJsonSingletonBlob(blob)
        : decodeMessage(shapes.get(kind)!, new Reader(Buffer.from(blob, 'base64')));
      if (!value) throw new Error('Invalid stored ' + kind + ' while indexing rankings');
      return sql`(${id}, ${JSON.stringify(rankingProjection(kind, value))}::jsonb)`;
    });
    await db.execute(sql`
      update ${entities} as e set ranking = v.ranking
      from (values ${sql.join(updates, sql`, `)}) as v(id, ranking)
      where e.id = v.id and e.ranking is null
    `);
    cursor = rows.at(-1)!.id;
  }
}

try {
  await backfill();
} finally {
  await client.end();
}
