# Telegram Video Scraper

A small TypeScript/Node.js project that connects to Telegram and downloads video posts from a public channel or username.

## Requirements

- Node.js 18+
- A Telegram API key from https://my.telegram.org

## Setup

1. Install dependencies:
   ```bash
   npm install
   ```
2. Copy the example environment file and fill in your values:
   ```bash
   copy .env.example .env
   ```
3. Run the scraper:
   ```bash
   npm run dev -- --channel @your_channel_name --limit 10
   ```

## Build

```bash
npm run build
```

## Notes

- This uses `gramjs` and requires Telegram authentication.
- The first run will ask for your phone number and login code.
- Downloads go into the `downloads/` folder by default.
