// Test-only routing. The production Worker must authorize authors at its own route boundary.
import { formRoomUpgrade, FormsYjsRoom as Room } from "../dist/index.mjs";

export class FormsYjsRoom extends Room {
  readStoredSnapshotSize() {
    return (
      this.ctx.storage.sql
        .exec("SELECT length(snapshot) AS bytes FROM form_draft WHERE singleton = 1")
        .toArray()[0]?.bytes ?? null
    );
  }

  interrupt(authorId) {
    for (const socket of this.ctx.getWebSockets(authorId)) {
      socket.close(1012, "Simulated service restart.");
    }
  }

  expireGrants(authorId) {
    const sockets = this.ctx.getWebSockets(authorId);
    for (const socket of sockets) {
      socket.serializeAttachment({ ...socket.deserializeAttachment(), expiresAt: 1 });
    }
    return sockets.length;
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const roomId = url.searchParams.get("room") ?? "first";
    const authorId = url.searchParams.get("author");
    const room = env.ROOMS.getByName(JSON.stringify(["tenant", roomId, "draft-1"]));
    if (url.pathname === "/room-id") return Response.json(room.id.toString());
    if (url.pathname === "/grant-version") {
      return Response.json(await room.getAuthorGrantVersion(authorId));
    }
    if (url.pathname === "/join") {
      if (!authorId) return new Response(null, { status: 403 });
      const pinnedVersion = url.searchParams.get("grantVersion");
      let grantVersion;
      if (pinnedVersion === null) grantVersion = await room.getAuthorGrantVersion(authorId);
      else if (pinnedVersion !== "legacy") grantVersion = Number(pinnedVersion);
      return room.fetch(
        formRoomUpgrade(request, {
          authorId,
          expiresAt: Date.now() + Number(url.searchParams.get("grantMs") ?? 60_000),
          ...(grantVersion !== undefined && { grantVersion }),
        }),
      );
    }
    if (url.pathname === "/initialize") {
      const definition = await request.json();
      try {
        return Response.json(await room.initialize(definition));
      } catch (error) {
        return Response.json({ message: error.message }, { status: 409 });
      }
    }
    if (url.pathname === "/disconnect") {
      return Response.json(await room.disconnectAuthor(authorId));
    }
    if (url.pathname === "/interrupt") {
      await room.interrupt(authorId);
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/expire-grants") {
      return Response.json(await room.expireGrants(authorId));
    }
    if (url.pathname === "/retire") {
      const sequence = url.searchParams.get("sequence");
      return Response.json(await room.retire(sequence === null ? undefined : Number(sequence)));
    }
    if (url.pathname === "/seal") {
      return Response.json(await room.sealForRollover(Number(url.searchParams.get("sequence"))));
    }
    if (url.pathname === "/capacity") return Response.json(await room.readCapacity());
    if (url.pathname === "/snapshot-size") {
      return Response.json(await room.readStoredSnapshotSize());
    }
    const sequence = url.searchParams.get("sequence");
    if (sequence !== null) return Response.json(await room.readDraftAt(Number(sequence)));
    return Response.json(await room.readDraft());
  },
};
