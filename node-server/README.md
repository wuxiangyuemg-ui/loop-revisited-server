# Loop Revisited Node Server

```bash
cp .env.example .env
npm install
npm start
```

Main endpoints:

- `GET /api/health`
- `GET /api/tracks`
- `POST /api/upload-track` with multipart field `track`
- `POST /api/upload-avatar` with multipart field `avatar`
- Socket.IO namespace: default `/socket.io/`

The WordPress plugin dynamically loads the Socket.IO browser client from:

```text
{PUBLIC_BASE_URL}/socket.io/socket.io.js
```
