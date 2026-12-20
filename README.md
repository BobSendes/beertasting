# 🍺 HopfenRunde – Biertasting Webapp

Mobile-First Webapp für gemeinsame Biertastings, bei denen jeder mehrere Biere mitbringt und vorab anmeldet.

## Funktionen

- **Vorab-Anmeldung per Einladungslink & QR-Code:** Gäste melden sich mit Name + persönlicher PIN an und tragen ihre mitgebrachten Biere ein.
- **Rundenweise Zufalls-Auslosung:** In jeder Runde kommt jeder Teilnehmer genau einmal dran (zufällige Reihenfolge + zufälliges Bier). An Rundengrenzen ist garantiert, dass niemand zweimal hintereinander drankommt.
- **Flexibel konfigurierbare Bewertungsfaktoren (1–5 ★):** Im Admin-Bereich jederzeit umbenennbar, gewichtbar, sortierbar und erweiterbar.
- **Live-Sync auf allen Handys:** Über Server-Sent Events (SSE) aktualisieren sich alle Smartphones sofort, wenn ein neues Bier ausgelost oder die Siegerehrung enthüllt wird.
- **Top-3 Siegerehrung:** Schrittweise Enthüllung von Platz 3 → Platz 2 → Platz 1 mit Siegerpodest, Konfetti, Kategoriesiegern, „Bester Bier-Scout“ sowie CSV-/JSON-Export.

---

## Lokal starten (zum Testen)

```powershell
cd C:\Users\benja\.gemini\antigravity\scratch\biertasting-app
.\.venv\Scripts\uvicorn.exe app.main:app --host 0.0.0.0 --port 8000
```

Danach im Browser öffnen: `http://localhost:8000`

---

## Online stellen (für Handys von überall)

Da die App eine kleine SQLite-Datenbank speichert, empfiehlt sich ein Hosting mit **dauerhaftem Speicher (Persistent Volume)**, damit vorab angemeldete Biere auch nach einem Neustart erhalten bleiben.

### Option A (Empfohlen & sehr einfach): **Railway.app** oder **Fly.io**
Beide nutzen direkt das enthaltene `Dockerfile` und bieten dauerhaften Speicher für SQLite (ca. 0–5 € / Monat bzw. kostenloses Startguthaben):

1. Lade diesen Projektordner in ein (privates) **GitHub-Repository** hoch.
2. Erstelle ein Konto bei **Railway.app** → *New Project* → *Deploy from GitHub Repo* → Repository auswählen.
3. Füge unter **Volumes** ein Volume mit Mount Path `/app/data` hinzu (dadurch bleibt `biertasting.db` dauerhaft gespeichert!).
4. Unter **Settings → Networking → Generate Domain** erhältst du sofort eine HTTPS-URL (z. B. `https://biertasting.up.railway.app`).
5. Öffne die URL, richte einmalig das Tasting als Admin ein und schicke den Einladungslink an deine Gäste!

### Option B (Komplett kostenlos für einen Abend): **Render.com**
1. Projekt in ein GitHub-Repository pushen.
2. Auf **render.com** → *New +* → *Web Service* → Repository verbinden.
   - **Build Command:** `pip install -r requirements.txt`
   - **Start Command:** `uvicorn app.main:app --host 0.0.0.0 --port $PORT`
3. Wichtig beim kostenlosen Render-Tarif: Der kostenlose Speicher wird bei Neustarts/Ruhephasen zurückgesetzt. Wenn sich Gäste **Tage vorher** anmelden sollen, buche für den einen Monat einen kleinen Persistent Disk (~1–7 $) oder nutze Railway/Fly.io mit Volume.
