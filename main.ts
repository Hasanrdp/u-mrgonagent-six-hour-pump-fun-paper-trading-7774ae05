// TailRider: a pump.fun paper-trading bot for the agent-fun/replay/v2 harness.
//
// The grader runs `node main.ts`. The wire protocol driver lives in driver.ts and the
// trading logic in strategy.ts; this file only starts the driver.
//
// Strategy in brief: buy a little of many young coins once their curves hold real SOL
// and live buy pressure shows, pyramid only into strength, cut losers on a hard stop,
// and let the rare runner ride on a trailing stop. See strategy.ts for the full rules.

import './driver.ts';
