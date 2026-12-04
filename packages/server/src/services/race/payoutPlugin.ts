// Background VENUS race ranking payout settlement.
//
// Runs once on server start (catching up any period that closed while the
// server was down) and then every minute. `SUMIRE_RACE_PAYOUT_TIMER=0` (or the
// `timer: false` plugin option) disables it, so tests start no timers.
import type { FastifyPluginAsync } from 'fastify';
import { db } from '../../db/client.ts';
import { publishedRaceIds } from './catalog.ts';
import { RACE_PAYOUT_TICK_MS, settleRacePayouts } from './payout.ts';

export interface RacePayoutPluginOptions {
  /** Override the env switch; false disables the timer (and the startup run). */
  timer?: boolean;
}

export const racePayoutPlugin: FastifyPluginAsync<RacePayoutPluginOptions> = async (
  app,
  opts,
) => {
  const enabled =
    opts.timer ?? process.env.SUMIRE_RACE_PAYOUT_TIMER !== '0';
  if (!enabled) return;

  let running = false;
  const runOnce = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      const now = Date.now();
      for (const raceId of publishedRaceIds()) {
        try {
          await settleRacePayouts(db, raceId, now);
        } catch (error: unknown) {
          console.error(`[race-payout] ${raceId}: settlement failed:`, error);
        }
      }
    } catch (error: unknown) {
      console.error('[race-payout]: settlement tick failed:', error);
    } finally {
      running = false;
    }
  };

  app.addHook('onReady', async () => {
    await runOnce();
  });

  const timer = setInterval(() => {
    void runOnce();
  }, RACE_PAYOUT_TICK_MS);
  timer.unref();

  app.addHook('onClose', async () => {
    clearInterval(timer);
  });
};
