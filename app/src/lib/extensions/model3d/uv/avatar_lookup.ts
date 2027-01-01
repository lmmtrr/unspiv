import { isHumanoidAvatar, isShadowedSyntheticAvatar } from "./humanoid_system";
import { state } from "./state";
import type { JSONValue, UnityObject } from "./types";

const referencedId = (pointer: JSONValue | undefined): string => String((pointer as Record<string, JSONValue> | null | undefined)?.path_id || "0");

const humanoidAvatarOf = (gameObjectId: string): UnityObject | null => {
  const avatarId = referencedId(state.animatorsByGameObjectId?.get(gameObjectId)?.m_Avatar as JSONValue | undefined);
  const avatar = avatarId === "0" ? undefined : state.avatarsByPathId?.get(avatarId);
  return avatar && isHumanoidAvatar(avatar) && !isShadowedSyntheticAvatar(avatar, state.avatarsByPathId?.values()) ? avatar : null;
};

export const humanoidAvatarAboveTransform = (transformId: string): UnityObject | null => {
  for (let id = transformId; id !== "0"; ) {
    const transform = state.transformsByPathId?.get(id);
    if (!transform) return null;
    const avatar = humanoidAvatarOf(referencedId(transform.m_GameObject as JSONValue | undefined));
    if (avatar) return avatar;
    id = referencedId(transform.m_Father as JSONValue | undefined);
  }
  return null;
};

export const humanoidAvatarAboveGameObject = (gameObjectId: string): UnityObject | null => {
  const father = state.transformsByGameObjectId?.get(gameObjectId)?.m_Father as JSONValue | undefined;
  return humanoidAvatarOf(gameObjectId) ?? humanoidAvatarAboveTransform(referencedId(father));
};
