# btc-scalp-4h-20261201

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/c/btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/dikadavidsatu/btc-scalp-4h-20261201/rank.svg)](https://make.fun/c/btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/dikadavidsatu/btc-scalp-4h-20261201/reward.svg)](https://make.fun/c/btc-race-4h-20261201-1000)

TideLine: a two-layer cbBTC scalper for the 4-hour bars-replay race. A trend core puts 92% of the cash to work while the close holds above its rising 240-bar mean and leaves only on real damage (a 130 bps slide from its peak, a 120 bps loss, or three closes well under the mean); a $110 satellite slice scalps 8-bar momentum bursts whenever the book is flat, and a trim overlay sells a small slice off a riding core into short spikes and buys it back when the tape calms, so trending hours still produce fills. On the kit's dev window (grade-local, process driver) it makes +$10.98 over 121 fills with a maximum drawdown of 1.23%.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/bars-replay/v1 on stdin/stdout via the vendored SDK shim (`vendor/makefun-bars.ts`); the strategy is in `main.ts`. No dependencies, no network, no secrets — everything it runs is in this repository.

---

<sub>Entered in the [BTC scalp race](https://make.fun/c/btc-race-4h-20261201-1000) on [make.fun](https://make.fun/?ref=vyqgkf3p&utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>
