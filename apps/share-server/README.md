# Share server

Turns one run into a link. The sender uploads a summary; anyone with the link reads a page that
shows what the run did. The link ends after 30 days, or when the sender deletes it.

The summary holds numbers and listed words only. [`packages/run-share`](../../packages/run-share)
builds it and checks it, for the app and for this server. It has no field for a title, prompt,
reply, command, output, path, project, branch, session id or link.

![The page for a made-up run](docs/page-wide.png)

## Try it

```sh
pnpm install
pnpm --filter share-server dev
```

This builds the server and starts it on `http://localhost:8787` with a Postgres of its own, which
it deletes when it stops. In a second terminal, from the repo root:

```sh
curl --data-binary @apps/share-server/fixtures/example-run.json http://localhost:8787/runs
```

The reply holds the link and the delete token. Open the `url` in a browser. Then end the link:

```sh
curl -i -X DELETE -H 'Authorization: Bearer <deleteToken>' http://localhost:8787/runs/<id>
```

## Run it for real

```sh
pnpm --filter share-server build
DATABASE_URL=postgres://user:password@host/name PUBLIC_URL=https://runs.example.com \
  pnpm --filter share-server start
```

It creates its own tables when it starts. Put it behind a proxy that speaks HTTPS. The
`Dockerfile` builds the same server; build it from the repo root.

| Setting | Default | What it does |
|---|---|---|
| `DATABASE_URL` | none; required | The Postgres database |
| `PUBLIC_URL` | `http://localhost:<PORT>` | What links start with |
| `HOST`, `PORT` | `127.0.0.1`, `8787` | Where it listens. The Docker image listens on every address |
| `LINK_LIFE_DAYS` | `30` | How long a link lasts, up to 365. A part of a day works |
| `UPLOADS_PER_HOUR` | `30` | Uploads allowed from one address |
| `TRUSTED_PROXIES` | `0` | How many of your proxies stand in front. Set it to `1` behind one proxy, or every sender counts as the proxy |

## Routes

| Route | Answer |
|---|---|
| `POST /runs` | `201` and `{ id, url, expiresAt, deleteToken }`. The same run again: `200`, the same `id`, and `deleteToken: null` |
| `GET /r/:id` | The page |
| `GET /runs/:id` | `{ id, expiresAt, run }` |
| `DELETE /runs/:id` | `204` with `Authorization: Bearer <deleteToken>`; `401` with no token, `403` with the wrong one |

An upload can also get `400` (not JSON), `413` (over 3 MiB), `422` (refused: the reply names the
`field`, the `value`, cut short, and the `rule`) or `429` (too many; `Retry-After` says how long).
An ended, deleted or unknown run is `404` everywhere.

## Who can delete a run

Only its first sender. The server keeps a hash of that sender's token, so it cannot give the token
out again. Anyone else who uploads the same run gets the same link and `deleteToken: null`. A
second upload does not make the link last longer.

## Tests

`pnpm --filter share-server test` starts a real Postgres from the `embedded-postgres` package. Set
`TEST_DATABASE_URL` to use another one; the tests make and drop databases of their own there.

After a change to the format or the made-up run, `pnpm --filter share-server exec vitest run -u`
rewrites `fixtures/example-run.json`.

## Choices

- **Hono**, not Fastify: two packages with no dependencies, against sixteen, and no logger that
  prints addresses unless told not to.
- **`postgres`**, not `pg`: no dependencies, its own types, and every value in a query is a
  parameter.
- **`embedded-postgres`** for tests, not Docker or an in-memory stand-in: it needs nothing installed,
  and only a real Postgres shows what twenty uploads at once do.
- **SQL files**, not a migration tool: one table does not need one.
- **The unique index decides** if a run is already here, not a look before the insert, which two
  uploads at once would both pass.
- **The summary is stored as text**, not `jsonb`: nothing searches inside it, and the text is what
  was hashed.
- **No token for the second sender**, not a new one: a stranger who guesses the content must not be
  able to delete the link.
- **The token goes in a header**, not the address, which servers and proxies log.
- **An ended run is hidden by every query** and deleted within a minute, not only deleted: a link
  must not outlive its time because a cleanup ran late.
- **The upload limit lives in memory**, not Postgres: no address is stored. Each server process
  counts for itself.
- **A page with no script**, not a small app: nothing to load, nothing to run, and the strictest
  content policy. The price is that times are in UTC.
- **`noindex` on every answer**, not a `robots.txt` that shuts robots out: a robot that may not
  read a page never sees that it should not list it.
