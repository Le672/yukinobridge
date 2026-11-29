"""Run by core-contract.mjs against an isolated local bridge."""
import asyncio
import base64
import hashlib
import json
import os
from pathlib import Path

import aiohttp
from yukino_core.transport import OneBotClient, OneBotError


async def until(predicate):
    async with asyncio.timeout(5):
        while not predicate():
            await asyncio.sleep(0.01)


async def main():
    received = []
    base = os.environ["CHECK_BASE"]
    client = OneBotClient(base.replace("http:", "ws:") + "/onebot/main/ws", os.environ["CHECK_API"], received.append, self_id="12345")
    await client.start()
    try:
        await until(lambda: client.snapshot()["connected"])
        async with aiohttp.ClientSession() as session:
            for group in (None, 77):
                async with session.post(base + "/admin/demo-message", json={"botId": "main", "text": "incoming contract", "userId": 42,
                    **({"groupId": group} if group else {})}, headers={"Authorization": "Bearer " + os.environ["CHECK_ADMIN"]}) as response:
                    assert response.status == 200
        await until(lambda: len(received) == 2)
        assert [item["session_id"] for item in received] == ["p:42", "g:77"]
        private = await client.send_message("private", "42", [{"type": "text", "data": {"text": "private reply"}}])
        assert (await client.call("get_msg", {"message_id": private["message_id"]}))["message_type"] == "private"
        await client.call("delete_msg", {"message_id": private["message_id"]})
        group = await client.send_message("group", "77", [{"type": "reply", "data": {"id": received[1]["message_id"]}},
            {"type": "text", "data": {"text": "quoted reply"}}])
        assert (await client.call("get_msg", {"message_id": group["message_id"]}))["message"][0]["type"] == "reply"
        binary = b"media-contract" * 140000
        expected = hashlib.sha256(binary).hexdigest()
        encoded = "base64://" + base64.b64encode(binary).decode()
        image = await client.send_message("private", "42", [{"type": "image", "data": {"file": encoded}}], timeout=90)
        assert image["sha256"] == expected
        nodes = [{"type": "node", "data": {"user_id": "42", "nickname": "cover", "content": [
            {"type": "text", "data": {"text": "preserved comment"}}, {"type": "image", "data": {"file": encoded}}]}},
            {"type": "node", "data": {"user_id": "42", "nickname": "video", "content": [
                {"type": "video", "data": {"file": encoded, "thumb": encoded}}]}}]
        forward = await client.call("send_group_forward_msg", {"group_id": "77", "messages": nodes}, timeout=120)
        assert forward["hashes"] == [expected] * 3
        readback = await client.call("get_forward_msg", {"message_id": forward["forward_id"]})
        assert [node["data"]["nickname"] for node in readback["messages"]] == ["cover", "video"]
        path = Path(os.environ["CHECK_DIRECTORY"]) / "chapter.zip"
        path.write_bytes(binary)
        upload = await client.call("upload_group_file", {"group_id": "77", "file": str(path), "name": "chapter.zip"}, timeout=90)
        assert upload["file_id"] == "group-file" and "message_id" not in upload and upload["sha256"] == expected
        await asyncio.gather(*(client.send_message("group", "77", [{"type": "text", "data": {"text": f"step-{i}"}}]) for i in range(1, 4)))
        try:
            await client.send_message("group", "77", [{"type": "text", "data": {"text": "unknown-result"}}])
        except OneBotError as error:
            assert error.uncertain
        else:
            raise AssertionError("Unknown result must remain uncertain")
        assert client.snapshot()["safe_retries"] == 1
        print(json.dumps({"transport": "actual Yukino Core OneBotClient", "qq": "simulated", "checks": ["Bearer auth", "private/group events",
            "quoted reply", "get/recall", "large image hash", "nested video and thumbnail hashes", "forward readback", "group file receipt",
            "three-step order", "no unknown-result replay"]}, ensure_ascii=False))
    finally:
        await client.stop()


asyncio.run(main())
