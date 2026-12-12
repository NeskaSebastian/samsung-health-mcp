# Samsung Health → Claude

Samsung Health nie ma publicznego API, więc nie da się połączyć Claude bezpośrednio z tą aplikacją.
Dane można jednak wyciągnąć z telefonu przez **Health Connect** (systemowy magazyn danych zdrowotnych
w Androidzie, do którego Samsung Health sam synchronizuje dane). Pośrednikiem jest gotowa, darmowa
aplikacja open source **HC Webhook** (Google Play: `com.hcwebhook.app`).

```
Samsung Health ──► Health Connect ──► HC Webhook ──► (A) Claude Desktop w domowym Wi-Fi
                                                 └─► (B) ten serwer ──► konektor w claude.ai (wszędzie)
```

## Krok 0: na telefonie (wspólny dla obu dróg)

1. **Samsung Health** → ⋮ → *Ustawienia* → *Health Connect*: włącz udostępnianie danych.
2. Zainstaluj **HC Webhook** ze Sklepu Play.
3. W HC Webhook nadaj uprawnienia Health Connect i w *Data Types* zaznacz to, co chcesz udostępnić:
   waga, tkanka tłuszczowa, BMR, kroki, dystans, kalorie, treningi, sen, tętno, tętno spoczynkowe,
   odżywianie, woda.
4. Zalecane ustawienia w *Data Types*: kroki, dystans i kalorie z rozdzielczością **Daily**
   (lub N minut) z włączonym **Count overlapping apps once**, żeby kroki z telefonu i zegarka
   nie liczyły się podwójnie. Tętno: **15 minut** zamiast 1 minuty.
5. Wyłącz optymalizację baterii dla HC Webhook (Ustawienia → Aplikacje → HC Webhook → Bateria →
   Bez ograniczeń), żeby synchronizacja w tle działała.

## Droga A: bez serwera, tylko w domowym Wi-Fi (Claude Desktop / Claude Code)

HC Webhook ma wbudowany serwer MCP na telefonie.

1. W HC Webhook: *Integrations* → włącz **Local HTTP server** i **MCP server** → *Copy setup*
   (skopiuje adres typu `http://192.168.1.23:8787/mcp` i token).
2. W Claude Desktop: *Ustawienia → Developer → Edit Config* i dodaj (Node.js musi być zainstalowany):

```json
{
  "mcpServers": {
    "samsung-health": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "http://192.168.1.23:8787/mcp",
               "--allow-http", "--header", "Authorization: Bearer TWOJ_TOKEN"]
    }
  }
}
```

3. Uruchom ponownie Claude Desktop. Działa tylko, gdy komputer i telefon są w tej samej sieci,
   a serwer w aplikacji jest włączony. Nie działa w aplikacji Claude na telefonie ani w claude.ai w przeglądarce.

## Droga B: dostęp z każdego miejsca (claude.ai, aplikacja mobilna Claude)

HC Webhook co jakiś czas wysyła dane do serwera z tego folderu (`server/`), a Claude czyta je przez
konektor MCP.

### 1. Serwer (Cloudflare Workers + D1)

Serwer działa na darmowym planie Cloudflare Workers, a dane trzyma w bazie D1 (SQLite).
Konfiguracja jest w `server/wrangler.toml`.

Wdrożenie lub aktualizacja (potrzebny token API Cloudflare z uprawnieniami
„Edit Cloudflare Workers” + „D1: Edit”):

```bash
cd server
npm ci
export CLOUDFLARE_API_TOKEN=...      # token API Cloudflare
npx wrangler deploy                  # publikuje kod
npx wrangler secret put SECRET       # tylko przy pierwszym wdrożeniu lub zmianie sekretu (min. 24 znaki)
```

Pierwsze wdrożenie na nowym koncie: `npx wrangler d1 create samsung-health`, a zwrócone
`database_id` wpisz do `wrangler.toml`.

Testy (lokalny symulator Cloudflare z lokalną bazą D1): `cd server && npm test`.
Lokalne uruchomienie: utwórz `server/.dev.vars` z linią `SECRET=...` (min. 24 znaki) i uruchom `npm run dev`.

Sprawdzenie, czy serwer działa: `https://TWOJ-ADRES/health` zwraca `{"ok":true,...}` wraz z czasem ostatniej synchronizacji.

### 2. Skonfiguruj HC Webhook

*Webhook URLs* → dodaj `https://TWOJ-ADRES/ingest`, format **JSON**, nagłówek
`Authorization: Bearer TWOJ_SEKRET`. Zamiast nagłówka możesz użyć adresu
`https://TWOJ-ADRES/ingest/TWOJ_SEKRET`.
Ustaw synchronizację np. co 60 minut i zrób pierwszą ręczną synchronizację z zakresem np. 90 dni.

### 3. Dodaj konektor w Claude

claude.ai → *Ustawienia* → *Konektory* → *Dodaj niestandardowy konektor*:

- Nazwa: `Samsung Health`
- URL: `https://TWOJ-ADRES/mcp/TWOJ_SEKRET`

Sekret w adresie działa jak hasło, więc nie udostępniaj tego adresu nikomu.

### Narzędzia, które widzi Claude

| Narzędzie | Co zwraca |
|---|---|
| `get_health_overview` | Podsumowanie N dni: waga i jej zmiana, tłuszcz, kroki, treningi, sen, tętno spoczynkowe |
| `get_body_composition` | Waga, % tłuszczu, masa beztłuszczowa, masa kości, BMR (kcal/dzień) |
| `get_daily_activity` | Kroki, dystans, kalorie i tętno dzień po dniu |
| `get_workouts` | Treningi: typ, czas, dystans, tętno |
| `get_sleep` | Sesje snu z fazami (light, deep, REM, awake) |
| `get_vitals` | Tętno spoczynkowe, HRV, ciśnienie, SpO2, oddechy, glukoza, temperatura, VO2max |
| `get_nutrition` | Kalorie, makroskładniki, woda, posiłki |
| `get_raw_records` | Surowe rekordy dowolnego typu |

