import { sql, type SQL } from 'drizzle-orm';
import userShape from '@sumire-sr/protocol/gen/Solis_Common_Proto_Transaction_User.ts';
import { decodeMessage, Reader } from '@sumire-sr/protocol/runtime/proto.ts';
import { accounts, playerEntities, players } from '../db/schema.ts';
import type { Executor } from '../db/tx.ts';
import { isSandbox } from '../profile.ts';
import { sandboxUserCompany } from '../profiles/sandbox/company.ts';
import { SANDBOX_DIVISION_ID } from '../profiles/sandbox/division.ts';
import { FAN_EVENT_RANKINGS } from './rankingProjection.ts';

export const DISPLAY_COUNT = 100;
type Board = 'Company' | 'Characters' | 'Quests' | 'Tower' | typeof FAN_EVENT_RANKINGS;

export async function playerDivision(playerId: string, rpc: string, tx: Executor) {
  const [self] = await tx.execute<{ division: string }>(sql`
    select ranking->>'division' as division from ${playerEntities}
    where player_id = ${playerId} and kind = 'User'
  `);
  if (self?.division == null) throw new Error(`${rpc}: missing user for ranking`);
  return self.division || SANDBOX_DIVISION_ID || '';
}

// Keep protobufs out of the sort and the placement counts. Only the displayed
// page and an optional off-page self row need player details.
export function rankingSource(division: string, kind: Board, key: string | string[] = '') {
  const divisions = division === SANDBOX_DIVISION_ID
    ? sql`u.ranking->>'division' in (${division}, '')` : sql`u.ranking->>'division' = ${division}`;
  const tower = kind === 'Tower';
  const scoreKey = kind === FAN_EVENT_RANKINGS ? key : 'score';
  const timeKey = kind === FAN_EVENT_RANKINGS ? key + ':time' : 'achieved';
  let score = sql`(r.ranking->>${scoreKey}::text)::bigint`;
  // First achievement wins a tie where recorded (inferred). Legacy records
  // without times predate new records and retain deterministic ID order.
  let time = sql`coalesce((r.ranking->>${timeKey}::text)::bigint, 0)`;
  if (tower) {
    score = sql`floor.number`;
    time = sql`(r.ranking->>'cleared')::bigint`;
  } else if (kind === 'Company') {
    const company = sandboxUserCompany();
    const total = company.EnjoyPoint + company.TrustPoint + company.SalaryPoint;
    score = isSandbox() ? sql`${total}::bigint` : sql`coalesce(${score}, 0)`;
  }
  return sql`
    select ${tower ? sql`distinct on (u.player_id)` : sql``}
           u.player_id as id, u.id as profile, r.id as points, ${score} as score, ${time} as achieved,
           r.ranking as stats
    from ${playerEntities} u
    join ${players} p on p.id = u.player_id
    join ${accounts} a on a.id = p.account_id
    ${kind === 'Company' ? sql`left join` : sql`join`} ${playerEntities} r
      on r.player_id = u.player_id and r.kind = ${tower ? 'Quests' : kind} and r.ranking is not null
      ${kind === 'Quests' || kind === 'Characters' ? sql`and r.entity_key = ${key}` : sql``}
    ${tower ? sql`join jsonb_array_elements_text(${JSON.stringify(key)}::jsonb)
      with ordinality as floor(quest, number) on floor.quest = r.entity_key` : sql``}
    where u.kind = 'User' and ${divisions} and a.deleted_at is null and not a.is_banned
      ${kind === 'Quests' || kind === FAN_EVENT_RANKINGS ? sql`and ${score} > 0` : sql``}
      ${tower ? sql`and ${time} > 0 order by u.player_id, floor.number desc` : sql``}
  `;
}

export async function rankingPosition(playerId: string, source: SQL, tx: Executor) {
  const [self] = await tx.execute<{ rank: number }>(sql`
    with scores as not materialized (${source})
    select 1 + (select count(*)::int from scores s
      where s.score > me.score or (s.score = me.score and s.id collate "C" < me.id)) as rank
    from scores me where me.id = ${playerId}
  `);
  return self?.rank ?? 0;
}

export async function rankingPlayers(
  playerId: string, rpc: string, tx: Executor, kind: Board, key?: string | string[],
) {
  const source = rankingSource(await playerDivision(playerId, rpc, tx), kind, key);
  const rows = await tx.execute<{
    id: string; name: string; level: number; public_id: string; profile: string;
    points: string | null; score: string; rank: number;
  }>(sql`
    with board as (
      select id, profile, points, score,
        (row_number() over (order by score desc, achieved, id collate "C"))::int as rank
      from (${source}) scores
    )
    select b.id, b.score::text, b.rank, p.name, p.level,
           coalesce(nullif(p.data->>'publicUserId', ''), p.id) as public_id,
           u.blob as profile, r.blob as points
    from board b
    join ${players} p on p.id = b.id
    join ${playerEntities} u on u.id = b.profile
    left join ${playerEntities} r on r.id = b.points
    where b.rank <= ${DISPLAY_COUNT} or b.id = ${playerId}
    order by b.rank
  `);
  return rows.map(row => ({
    player: { id: row.id, name: row.name, level: row.level },
    userId: row.public_id, rank: row.rank, score: BigInt(row.score), points: row.points,
    user: decodeMessage(userShape, new Reader(Buffer.from(row.profile, 'base64'))),
  }));
}
