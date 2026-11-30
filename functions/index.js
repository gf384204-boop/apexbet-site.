const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");

initializeApp();
const db = getFirestore();
const ADMIN_UID = "vceiCD7LFfV0HdjHL1Sgbs0mv242";
const MAX_AMOUNT = 1000000;

function requireUser(request) {
  if (!request.auth) throw new HttpsError("unauthenticated", "Entre na sua conta.");
  return request.auth.uid;
}
function validAmount(value) {
  return Number.isSafeInteger(value) && value >= 1 && value <= MAX_AMOUNT;
}
function requireAdmin(uid) {
  if (uid !== ADMIN_UID) throw new HttpsError("permission-denied", "Acesso administrativo não autorizado.");
}
function transactionEntry(tx, uid, id, data) {
  const ref = db.doc(`wallets/${uid}/transactions/${id}`);
  tx.set(ref, { ...data, createdAt: FieldValue.serverTimestamp() });
}

exports.createWalletRequest = onCall(async (request) => {
  const uid = requireUser(request);
  const { type, amount } = request.data || {};
  if (!["add", "withdraw"].includes(type)) throw new HttpsError("invalid-argument", "Tipo de solicitação inválido.");
  if (!validAmount(amount)) throw new HttpsError("invalid-argument", "Quantidade inválida.");
  const userSnap = await db.doc(`users/${uid}`).get();
  if (!userSnap.exists) throw new HttpsError("failed-precondition", "Perfil da conta não encontrado.");
  const profile = userSnap.data();
  const ref = db.collection("walletRequests").doc();
  await ref.set({
    uid,
    username: String(profile.username || "Usuário"),
    accountNumber: profile.accountNumber,
    type,
    amount,
    status: "pending",
    createdAt: FieldValue.serverTimestamp()
  });
  return { requestId: ref.id };
});

exports.transferCredits = onCall(async (request) => {
  const uid = requireUser(request);
  const { targetAccountNumber, amount } = request.data || {};
  if (!Number.isSafeInteger(targetAccountNumber) || targetAccountNumber < 1 || !validAmount(amount))
    throw new HttpsError("invalid-argument", "ID ou quantidade inválidos.");

  const matches = await db.collection("users").where("accountNumber", "==", targetAccountNumber).limit(2).get();
  if (matches.empty) throw new HttpsError("not-found", "Conta destinatária não encontrada.");
  if (matches.size !== 1) throw new HttpsError("failed-precondition", "ID de conta duplicado. Contate a administração.");
  const recipientUid = matches.docs[0].id;
  if (recipientUid === uid) throw new HttpsError("invalid-argument", "Não é possível transferir para sua própria conta.");

  const senderWallet = db.doc(`wallets/${uid}`);
  const recipientWallet = db.doc(`wallets/${recipientUid}`);
  const transferRef = db.collection("transfers").doc();
  await db.runTransaction(async (tx) => {
    const [senderSnap, recipientSnap] = await Promise.all([tx.get(senderWallet), tx.get(recipientWallet)]);
    const senderBalance = senderSnap.exists ? Number(senderSnap.data().balance || 0) : 0;
    const recipientBalance = recipientSnap.exists ? Number(recipientSnap.data().balance || 0) : 0;
    if (!Number.isSafeInteger(senderBalance) || senderBalance < amount)
      throw new HttpsError("failed-precondition", "Saldo insuficiente.");
    tx.set(senderWallet, { balance: senderBalance - amount, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    tx.set(recipientWallet, { balance: recipientBalance + amount, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    tx.set(transferRef, { fromUid: uid, toUid: recipientUid, amount, createdAt: FieldValue.serverTimestamp() });
    transactionEntry(tx, uid, transferRef.id, { type: "transfer_out", direction: "out", amount, description: `Transferência para conta ${targetAccountNumber}` });
    transactionEntry(tx, recipientUid, transferRef.id, { type: "transfer_in", direction: "in", amount, description: "Transferência recebida" });
  });
  return { transferId: transferRef.id };
});

exports.adminReviewRequest = onCall(async (request) => {
  const uid = requireUser(request);
  requireAdmin(uid);
  const { requestId, decision } = request.data || {};
  if (typeof requestId !== "string" || !["approve", "reject"].includes(decision))
    throw new HttpsError("invalid-argument", "Dados de análise inválidos.");

  const requestRef = db.doc(`walletRequests/${requestId}`);
  await db.runTransaction(async (tx) => {
    const reqSnap = await tx.get(requestRef);
    if (!reqSnap.exists) throw new HttpsError("not-found", "Solicitação não encontrada.");
    const item = reqSnap.data();
    if (item.status !== "pending") throw new HttpsError("failed-precondition", "Esta solicitação já foi analisada.");
    const walletRef = db.doc(`wallets/${item.uid}`);
    const walletSnap = await tx.get(walletRef);
    const balance = walletSnap.exists ? Number(walletSnap.data().balance || 0) : 0;

    if (decision === "approve") {
      if (item.type === "add") {
        tx.set(walletRef, { balance: balance + item.amount, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        transactionEntry(tx, item.uid, requestId, { type: "admin_credit", direction: "in", amount: item.amount, description: "Créditos adicionados após aprovação" });
      } else {
        if (balance < item.amount) throw new HttpsError("failed-precondition", "Saldo insuficiente para aprovar esta retirada.");
        tx.set(walletRef, { balance: balance - item.amount, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        transactionEntry(tx, item.uid, requestId, { type: "admin_debit", direction: "out", amount: item.amount, description: "Créditos retirados após aprovação" });
      }
    }
    tx.update(requestRef, {
      status: decision === "approve" ? "approved" : "rejected",
      reviewedBy: uid,
      reviewedAt: FieldValue.serverTimestamp()
    });
  });
  return { ok: true };
});
