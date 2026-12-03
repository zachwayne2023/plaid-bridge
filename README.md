# plaid-bridge

Private bridge between Plaid and the Debt-Free Tracker. It holds the Plaid keys and the bank connections, shows a password-protected page for connecting banks, and gives the tracker's daily update a read-only snapshot.

## Environment variables (Vercel → Settings → Environment Variables)

| Name | What to put |
|---|---|
| `PLAID_CLIENT_ID` | From Plaid Dashboard → Team Settings → Keys |
| `PLAID_SECRET` | The **Production** secret from the same page |
| `PLAID_ENV` | `production` |
| `BRIDGE_KEY` | A long random password (24+ characters). Used to unlock the page and by the daily sync. |
| `KV_REST_API_URL` / `KV_REST_API_TOKEN` | Added automatically when Upstash Redis is connected |
| `PLAID_REDIRECT_URI` | Optional. Only needed if a bank's sign-in redirects back (OAuth on phones). |

After adding or changing variables, redeploy (Deployments → ⋯ → Redeploy).

## Endpoints (all need the `x-bridge-key` header)

- `GET /api/items` – connected banks (names only)
- `POST /api/link-token` – opens Plaid's connect window
- `POST /api/exchange` – saves a new bank connection
- `GET /api/sync?days=10` – balances, card/loan details and recent transactions

Plaid Trial: up to 10 bank connections total; removing one does not free its slot.
