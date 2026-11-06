# Web viewer vs desktop viewer: scene comparison

Based on two screenshots of a similar scene (desktop viewer vs web viewer). Code has not been checked.

> Historical note (2026-11-06): written on 2026-11-04 as a first impression, and the theory below was never tested. Since then the web viewer got a brightness cap for media surfaces (`PICTURE_BRIGHTNESS`), a lighting fill for avatars (`AVATAR_FILL`) and other rendering changes, so the washed-out and avatar findings may no longer apply. See `web/HANDOVER_TODO.md`.

## Problems seen in the web version

1. **The floor has lost its texture.** The desktop viewer shows tan tiles and a rope-net rug with depth. The web floor is flat cream-white, and only the blue "WELCOME" rug shows through, with no rope detail. The floor texture probably never loaded, or fell back to a default white.
2. **The scene is washed out.** Walls, floor and pillars are close to pure white with no shading. The desktop view has gray, shaded walls and real contrast. The HUD says `shadows off`, so lighting and ambient levels are probably too bright. Missing textures would also leave white surfaces.
3. **The avatar's torso is wrong.** The web avatar has a bare back with a dark artifact on it. The desktop avatar's tunic covers the back and shoulders. The arms, legs and skirt are also blocky and aliased in the web view. That points to the clothing or mesh layer not rendering on the torso, plus low-res textures or LOD on the avatar.
4. **The texture budget is over its limit.** The HUD reads `tex 906/864 (44.9MB)`, so 906 textures are in use against a budget of 864. That would explain the fallback white surfaces and the low-res avatar textures.
5. **The wall panels may be rendered differently (uncertain).** The web "skin" panels look skewed and overexposed compared with the desktop ones, but the camera angle is slightly different.

## Likely cause

The most likely common cause is the texture budget and eviction (items 1, 3 and 4). Lighting (item 2) may be separate.

## Next step

Look at the web client's texture budget and eviction logic in `web/`, and try raising the cap.
