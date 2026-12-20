# 🚀 HopfenRunde kostenlos online stellen (GitHub Pages + Firebase)

Dauert ca. **5 Minuten**, kostet **0 €** (keine Kreditkarte nötig) und läuft rund um die Uhr auf allen Handys mit Echtzeit-Sync!

---

## Teil 1: Kostenlose Firebase-Datenbank anlegen (2 Min.)

1. Öffne **https://console.firebase.google.com** und melde dich mit deinem Google-Konto an.
2. Klicke auf **„Projekt erstellen“** → Name z. B. `biertasting` → *Google Analytics* kannst du **ausschalten** → **Projekt erstellen**.
3. Klicke im linken Menü auf **Erstellen → Firestore Database → Datenbank erstellen**:
   - Standort: z. B. `eur3 (europe-west)` (Europa).
   - Sicherheitsregeln: Wähle **„Im Testmodus starten“** (gilt 30 Tage – perfekt für ein einmaliges Event! Falls es länger laufen soll, kannst du später den Inhalt von `docs/firestore.rules` unter *Firestore → Regeln* einfügen).
   - Klicke auf **Erstellen**.
4. Gehe links oben auf das **Zahnrad → Projekteinstellungen**, scrolle nach unten zu **„Deine Apps“** und klicke auf das Web-Symbol **`</>`**.
   - App-Spitzname: `hopfenrunde` (Firebase Hosting **nicht** anhaken) → **App registrieren**.
5. Firebase zeigt dir jetzt einen Block `const firebaseConfig = { ... };`.
   - Öffne die Datei **`docs/firebase-config.js`** und ersetze die 6 Platzhalter-Zeilen durch deine echten Werte aus Firebase. Speichern!

---

## Teil 2: Auf GitHub Pages hochladen (3 Min.)

### Weg A – Ganz einfach im Browser (ohne Git-Kommandos)
1. Öffne **https://github.com/new** und erstelle ein neues **öffentliches (Public)** Repository, z. B. `biertasting`. *(Hinweis: Im kostenlosen GitHub-Tarif muss ein GitHub-Pages-Repo öffentlich sein – die Einladung zur App ist aber trotzdem durch deinen Einladungs-Code geschützt!)*
2. Klicke auf **„uploading an existing file“**.
3. Ziehe den kompletten **Inhalt** des Ordners `docs/` (also `index.html`, `styles.css`, `firebase-config.js` und den Ordner `js/`) per Drag-and-Drop ins Browserfenster und klicke unten auf **Commit changes**.
4. Gehe im Repository oben auf **Settings → Pages**:
   - **Source:** `Deploy from a branch`
   - **Branch:** `main` und Ordner `/ (root)` → **Save**.
5. Nach ca. 1 Minute erscheint oben deine fertige HTTPS-Adresse, z. B.:
   `https://<dein-github-name>.github.io/biertasting/`

### Weg B – Per Git (wenn du das ganze Projekt-Repo pushst)
Wenn du das gesamte Projekt-Verzeichnis `biertasting-app` pushst, wähle unter **Settings → Pages** einfach:
- **Branch:** `main` und Ordner **`/docs`** → **Save**.

---

## Teil 3: Loslegen! 🍻

1. Öffne deine neue GitHub-Pages-URL am PC oder Handy.
2. Richte einmalig dein Tasting ein (Titel + Admin-Name + Admin-PIN).
3. Im **Admin-Tab** findest du sofort den **Einladungslink** (und QR-Code) zum Verschicken per WhatsApp/Signal – deine Freunde können sich direkt anmelden und ihre Biere eintragen!
4. *(Tipp)* Wenn du vor dem echten Abend testen möchtest, kannst du im Admin-Tab ganz unten auf **„🔄 Testlauf zurücksetzen“** klicken, um Test-Auslosungen und Test-Bewertungen sauber zu löschen.
