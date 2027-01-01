import type { FirebaseApp } from "firebase/app";
import type { Auth, GoogleAuthProvider, User } from "firebase/auth";
import type { Firestore } from "firebase/firestore";
import firebaseConfig from "../../firebase-applet-config.json";

export enum OperationType {
  CREATE = "create",
  UPDATE = "update",
  DELETE = "delete",
  LIST = "list",
  GET = "get",
  WRITE = "write",
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export interface FirebaseRuntimeServices {
  app: FirebaseApp;
  db: Firestore;
  auth: Auth;
  googleProvider: GoogleAuthProvider;
}

let servicesPromise: Promise<FirebaseRuntimeServices> | null = null;
let cachedServices: FirebaseRuntimeServices | null = null;

/**
 * Loads Firebase App + Auth + Firestore SDK chunks asynchronously in the background
 * so initial UI/camera startup is never blocked by 5MB+ Firebase dev/SDK bundles.
 */
export function getFirebaseServices(): Promise<FirebaseRuntimeServices> {
  if (cachedServices) return Promise.resolve(cachedServices);
  if (!servicesPromise) {
    servicesPromise = (async () => {
      const [{ initializeApp }, authMod, firestoreMod] = await Promise.all([
        import("firebase/app"),
        import("firebase/auth"),
        import("firebase/firestore"),
      ]);
      const app = initializeApp(firebaseConfig);
      const db = firestoreMod.getFirestore(
        app,
        firebaseConfig.firestoreDatabaseId
      );
      const auth = authMod.getAuth(app);
      const googleProvider = new authMod.GoogleAuthProvider();
      cachedServices = { app, db, auth, googleProvider };
      return cachedServices;
    })().catch((err) => {
      servicesPromise = null;
      throw err;
    });
  }
  return servicesPromise;
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const currentUser = cachedServices?.auth.currentUser ?? null;
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: currentUser?.uid,
      email: currentUser?.email,
      emailVerified: currentUser?.emailVerified,
      isAnonymous: currentUser?.isAnonymous,
      tenantId: currentUser?.tenantId,
      providerInfo:
        currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error("Firestore Error:", JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

let connectionTested = false;
export async function testFirestoreConnection(): Promise<void> {
  if (connectionTested) return;
  connectionTested = true;
  try {
    const [{ db }, firestoreMod] = await Promise.all([
      getFirebaseServices(),
      import("firebase/firestore"),
    ]);
    await firestoreMod.getDocFromServer(
      firestoreMod.doc(db, "test", "connection")
    );
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.includes("the client is offline")
    ) {
      console.error("Please check your Firebase configuration.");
    }
  }
}

export function subscribeAuthState(
  onChange: (user: User | null) => void
): () => void {
  let cancelled = false;
  let unsubInner: (() => void) | null = null;

  void (async () => {
    try {
      const [{ auth }, authMod] = await Promise.all([
        getFirebaseServices(),
        import("firebase/auth"),
      ]);
      if (cancelled) return;
      unsubInner = authMod.onAuthStateChanged(auth, onChange);
    } catch (err) {
      console.warn("Background auth listener skipped:", err);
      if (!cancelled) onChange(null);
    }
  })();

  return () => {
    cancelled = true;
    unsubInner?.();
  };
}

export async function signInWithGoogle(): Promise<User | null> {
  const [{ auth, googleProvider }, authMod] = await Promise.all([
    getFirebaseServices(),
    import("firebase/auth"),
  ]);
  const cred = await authMod.signInWithPopup(auth, googleProvider);
  return cred.user;
}

export async function signOutAccount(): Promise<void> {
  const [{ auth }, authMod] = await Promise.all([
    getFirebaseServices(),
    import("firebase/auth"),
  ]);
  await authMod.signOut(auth);
}
