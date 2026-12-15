/**
 * Stacking level for the chrome at the screen edges: the sidebar and its
 * collapse button on the left, and the camera / hand / face / bell row on the
 * right.
 *
 * Every view must stay below this level, so no page can draw over these icons.
 * A page modal uses z-50 on purpose, which is lower. Only the open approval
 * list sits higher, because it belongs to the bell itself.
 */
export const CHROME_Z_INDEX = 100;
