from fastapi import APIRouter, WebSocket, WebSocketDisconnect
from jose import jwt, JWTError
from models import User, Message, PublicKey, SignalBundle, PreKeyPool
from sqlalchemy import select, insert, delete
from database import SessionLocal
import json, time

router = APIRouter()
active_ws: dict[int, WebSocket] = {}

SECRET = "Thanhbjim@$@&^@&%^&RFghgjSachin"


@router.websocket("")
async def ws_endpoint(ws: WebSocket):
    await ws.accept()

    token = ws.query_params.get("token")
    if not token:
        await ws.close(code=4401)
        return

    try:
        payload = jwt.decode(token, SECRET, algorithms=["HS256"])
        me_id = int(payload["user_id"])
    except (JWTError, ValueError, TypeError):
        await ws.close(code=4401)
        return

    async with SessionLocal() as db:
        user = await db.get(User, me_id)
        if not user:
            await ws.close(code=4401)
            return
        me_username = user.username

    active_ws[me_id] = ws

    try:
        while True:
            raw = await ws.receive_text()
            msg = json.loads(raw)
            mtype = msg.get("type")

            # ------- PUBLISH SIGNAL BUNDLE -------
            if mtype == "publish_signal_bundle":
                """
                Stores the user's X3DH base bundle (identityKey + signedPreKey)
                and uploads their one-time pre-key pool.

                Payload: {
                    signal_bundle:  { registrationId, identityKey, signedPreKey }
                                    — no preKey here, those live in the pool
                    prekey_pool:    [ { keyId, publicKey }, ... ]
                    anamorphic_aPK: {}
                }
                """
                base_bundle = msg["signal_bundle"]
                pool        = msg.get("prekey_pool", [])

                async with SessionLocal() as db:
                    # Upsert base bundle
                    existing = await db.scalar(
                        select(SignalBundle).where(SignalBundle.user_id == me_id)
                    )
                    if existing:
                        existing.signal_bundle  = base_bundle
                        existing.anamorphic_apk = msg.get("anamorphic_aPK", {})
                    else:
                        db.add(SignalBundle(
                            user_id=me_id,
                            signal_bundle=base_bundle,
                            anamorphic_apk=msg.get("anamorphic_aPK", {}),
                        ))

                    # Replace pool: delete old unused keys, insert new ones
                    await db.execute(
                        delete(PreKeyPool).where(
                            PreKeyPool.user_id == me_id,
                            PreKeyPool.used == False,
                        )
                    )
                    for pk in pool:
                        db.add(PreKeyPool(
                            user_id=me_id,
                            key_id=int(pk["keyId"]),
                            public_key=pk["publicKey"],
                            used=False,
                        ))
                    await db.commit()

                await ws.send_text(json.dumps({
                    "type": "ok",
                    "action": "bundle_published",
                    "pool_size": len(pool),
                }))

            # ------- FETCH SIGNAL BUNDLE -------
            elif mtype == "fetch_signal_bundle":
                """
                Returns the peer's base bundle + one unique one-time pre-key
                popped from their pool. Each caller gets a different pre-key,
                so X3DH produces independent shared secrets per session.

                If the pool is exhausted the bundle is returned without a preKey
                (Signal still works — X3DH without a one-time pre-key is weaker
                but not broken; the signedPreKey still provides forward secrecy).
                """
                target_username = msg.get("target_username")
                async with SessionLocal() as db:
                    target = await db.scalar(
                        select(User).where(User.username == target_username)
                    )
                    if not target:
                        await ws.send_text(json.dumps({"type": "error", "message": "user_not_found"}))
                        continue

                    bundle_row = await db.scalar(
                        select(SignalBundle).where(SignalBundle.user_id == target.id)
                    )
                    if not bundle_row:
                        await ws.send_text(json.dumps({
                            "type": "signal_bundle_not_ready",
                            "target_username": target_username,
                        }))
                        continue

                    # Pop one unused pre-key from the pool
                    prekey_row = await db.scalar(
                        select(PreKeyPool)
                        .where(PreKeyPool.user_id == target.id, PreKeyPool.used == False)
                        .order_by(PreKeyPool.id)
                        .limit(1)
                    )
                    prekey = None
                    if prekey_row:
                        prekey = {"keyId": prekey_row.key_id, "publicKey": prekey_row.public_key}
                        prekey_row.used = True
                        await db.commit()

                # Assemble full bundle for the requester
                full_bundle = dict(bundle_row.signal_bundle)
                if prekey:
                    full_bundle["preKey"] = prekey
                # else: no preKey — X3DH without OPK, still secure

                await ws.send_text(json.dumps({
                    "type": "signal_bundle",
                    "target_username": target_username,
                    "signal_bundle": full_bundle,
                    "anamorphic_aPK": bundle_row.anamorphic_apk,
                    "prekeys_remaining": await _count_remaining(target.id),
                }))

            # ------- GET PUBKEY (anamorphic) -------
            elif mtype == "get_pubkey":
                target_username = msg["target_username"]
                async with SessionLocal() as db:
                    target = await db.scalar(
                        select(User).where(User.username == target_username)
                    )
                    if not target:
                        await ws.send_text(json.dumps({"type": "user_not_found"}))
                        continue
                    target_pubkey = await db.scalar(
                        select(PublicKey).where(PublicKey.user_id == target.id)
                    )
                    if not target_pubkey or not target_pubkey.pubkey:
                        await ws.send_text(json.dumps({"type": "pubkey_not_found"}))
                        continue
                await ws.send_text(json.dumps({
                    "type": "pubkey",
                    "target_username": target_username,
                    "pubkey": target_pubkey.pubkey,
                }))

            # ------- SEND CIPHERTEXT -------
            elif mtype == "ciphertext":
                target_username = msg["to"]
                ts = int(time.time())
                async with SessionLocal() as db:
                    target = await db.scalar(
                        select(User).where(User.username == target_username)
                    )
                    if not target:
                        await ws.send_text(json.dumps({"type": "user_not_found"}))
                        continue
                    await db.execute(
                        insert(Message).values(
                            sender_id=me_id,
                            receiver_id=target.id,
                            body=msg["body"],
                            timestamp=ts,
                            delivered=target.active_status,
                        )
                    )
                    await db.commit()

                outgoing = json.dumps({
                    "type": "message",
                    "from": me_id,
                    "to": target.id,
                    "body": msg["body"],
                    "timestamp": ts,
                })
                target_ws = active_ws.get(target.id)
                if target_ws:
                    await target_ws.send_text(outgoing)
                sender_ws = active_ws.get(me_id)
                if sender_ws:
                    await sender_ws.send_text(outgoing)

    except WebSocketDisconnect:
        pass
    finally:
        active_ws.pop(me_id, None)


async def _count_remaining(user_id: int) -> int:
    """How many unused pre-keys are left in the pool for this user."""
    async with SessionLocal() as db:
        rows = await db.scalars(
            select(PreKeyPool).where(
                PreKeyPool.user_id == user_id,
                PreKeyPool.used == False,
            )
        )
        return len(list(rows))
