export function photoFitsCharacter(characterId: string, allowed: readonly string[] | undefined): boolean {
  return !allowed?.length || allowed.includes(characterId);
}

export function accessoryFitsCharacter(characterId: string, owner: string | null | undefined): boolean {
  return !owner || owner === characterId;
}
