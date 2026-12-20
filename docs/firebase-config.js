/**
 * FIREBASE KONFIGURATION (Projekt: hopfenrunde-tasting)
 * ----------------------
 * Hinweis: Diese Werte sind öffentliche Web-SDK-Identifikatoren und dürfen im
 * GitHub-Pages-Repo stehen.
 */

export const firebaseConfig = {
  apiKey: "AIzaSyBP4Emw4oZQSp8YNIPjwCQxIx211bIGulc",
  authDomain: "hopfenrunde-tasting.firebaseapp.com",
  projectId: "hopfenrunde-tasting",
  storageBucket: "hopfenrunde-tasting.firebasestorage.app",
  messagingSenderId: "597969663554",
  appId: "1:597969663554:web:90ad05e496bd4ae2465fdb",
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
