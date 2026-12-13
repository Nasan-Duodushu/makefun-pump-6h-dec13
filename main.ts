// Entry point: shelf-breakout scalper (see strategy.ts for the idea).
// The vendor shim is the kit's own SDK, vendored byte-identical as the
// kit instructs; all trading logic is in strategy.ts.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
