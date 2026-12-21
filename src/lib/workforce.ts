export const api = "/api/workforce/";
export const time = (minutes: number) =>
  Math.floor(minutes / 60) + "h " + (minutes % 60) + "m";
export const stamp = (s: string) => new Date(s).toLocaleString();
