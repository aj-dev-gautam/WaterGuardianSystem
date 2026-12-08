# Smart Water Guardian

The project includes a dependency-free Node.js server for the static frontend and its same-origin JSON API. The API stores accounts, reports, and thresholds in `data/store.json`.
# Live Website
 click here to visit our website
 https://comfy-torrone-27bf40.netlify.app/

## Run locally

Install Node.js 18 or newer, open a terminal in this folder, then run:

```sh
npm start
```

Open `http://127.0.0.1:3000`. The demo account is created automatically on first launch:

**Email:** `demo@gniot.net.in`  
**Password:** `Water@1234`

Run the API and simulation regression checks with:

```sh
npm test
```

## Hosting note

A static Netlify site serves the HTML, CSS, and JavaScript, but it does not run `server.js`. The sign-in, account creation, issue reports, profile, and saved thresholds require this Node API to be deployed with the site on the same origin (or behind a same-origin reverse proxy). For a Node host that requires a public bind address, set `HOST=0.0.0.0` and provide its assigned `PORT`.

This prototype uses a local JSON file and in-memory sessions. Use persistent database-backed storage and durable session handling before deploying it for real users. Campus readings are illustrative sample data, not live sensor measurements.

## API routes

- `POST /api/auth/signup`, `POST /api/auth/login`, `POST /api/auth/logout`
- `GET /api/auth/session`
- `GET /api/zones`
- `GET /api/reports`, `POST /api/reports`
- `PATCH /api/profile`
- `GET /api/settings`, `PUT /api/settings`
- `GET /api/health`

Authentication uses an HTTP-only same-site session cookie. Passwords are stored as salted scrypt hashes.
