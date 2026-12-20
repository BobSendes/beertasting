/**
 * FIREBASE KONFIGURATION
 * ----------------------
 * Trage hier die 6 Werte aus deinem Firebase-Projekt ein:
 * Firebase Console -> Projekteinstellungen -> Deine Apps -> Web-App (</>) -> SDK-Setup
 *
 * Hinweis: Diese Werte dürfen öffentlich in deinem GitHub-Pages-Repo stehen –
 * sie identifizieren nur dein Firebase-Projekt.
 */

export const firebaseConfig = {
  apiKey: "HIER_API_KEY_EINFUEGEN",
  authDomain: "DEIN-PROJEKT.firebaseapp.com",
  projectId: "DEIN-PROJEKT",
  storageBucket: "DEIN-PROJEKT.firebasestorage.app",
  messagingSenderId: "000000000000",
  appId: "1:000000000000:web:000000000000",
};

export function isFirebaseConfigured() {
  return Boolean(
    firebaseConfig &&
      firebaseConfig.apiKey &&
      !firebaseConfig.apiKey.includes("HIER_API_KEY") &&
      firebaseConfig.projectId &&
      !firebaseConfig.projectId.includes("DEIN-PROJEKT")
  );
}
