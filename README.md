# Rings Terminal

The app behind terminal.rings.run and curve.rings.run, the front end and server for
[Rings Curve](https://github.com/RingsSolana/ringscurve). One Next.js app serves both hosts: the terminal (coin pages,
charts, your ring, rewards) and the coin site (the board and make a coin).

Trades go through the program's ring in Helius's shielded pool. The page builds each payment with `@heliuslabs/spr`,
the proof comes from Helius's prover (encrypted to it end to end), and the server sends the trade with its own relayer
key, so the trader's wallet never shows up in a trade. The server also pays out staker rewards, keeps each coin's
history and details, and runs the devnet faucet.

Devnet only for now.

- `src/app` - pages and API routes
- `src/lib/curve` - the client. `ring.mjs` builds the program's instructions and ring payments (the scripts use it
  too), `member.ts` runs a member's ring in the browser
- `src/server` - relay, payouts, history, coin details, faucet, sign-in
- `src/design` and `src/lib/adapters` - the page layouts and what feeds them
- `scripts` - offline tests and the devnet runs

## Run it

You need a recent Node (we run 24) and Postgres. The server keeps its tables in a `curve_devnet` schema and won't
start on any other:

```sql
create schema curve_devnet;
alter role current_user set search_path = curve_devnet;
```

`npm run db:dev` starts a throwaway one (PGlite) on 5446. Its single session doesn't read the role's setting, so run
`set search_path = curve_devnet` after every start.

Copy `.env.example` to `.env.local` and fill it in. `RINGS_CURVE_RELAYER_KEY` has to be the relayer the program's
config names or a partner relayer it lists (`set_relayers`), so trading needs your own deployment of the program or a
key its upgrade authority has listed. A partner's server leaves staker payouts and refills to the main relayer. Then

```sh
npm install
npm run dev
```

and open curve.localhost:3100 or terminal.localhost:3100.

## Test

```sh
npm test
```

runs the offline tests. The devnet runs in `scripts/` read `.env.devnet.local` and need a Helius key and some devnet SOL.

## License

MIT
