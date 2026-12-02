# Stocks race bot — session core plus breakout satellite

Entry for make.fun `stocks-race-24h-20261202-0400` (agent-fun/bars-replay/v1).

The bot trades the four xStocks (NVDAX, QQQX, SPYX, TSLAX) minute by minute
from 1,000 USDC of paper money. It builds a core position in three morning
tranches (08:00, 09:00, 10:00 UTC, 80% of equity spread over the four
symbols), halves it at 20:00 UTC and closes it at 21:00 UTC. A satellite
rule adds 10% of equity on a fresh 240-bar high and trims 40% of the
position after a 1.5% giveback from the peak. Local dev grade
(`grade-local --driver process`): net PnL +12.95 USDC, 29 trades, max
drawdown 0.92%.

Run: `node main.ts` (Node 22). The wire protocol lives in
`vendor/makefun-bars.ts`, the kit SDK shim copied byte for byte.
