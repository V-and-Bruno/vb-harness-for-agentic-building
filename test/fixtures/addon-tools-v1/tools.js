import { total } from "./calc.js";

export async function client_total({ client }) {
  return { client, sum: total((await vbh.storage.get("rows")) ?? [], client) };
}

export const week_report = async ({ week, what }) => {
  const { settings } = await vbh.info();
  const answer = await vbh.request(`${settings.shop}/${what}?week=${week}`);
  return answer.json();
};
