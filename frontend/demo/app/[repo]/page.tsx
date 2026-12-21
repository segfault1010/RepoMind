import repos from "../../public/public-data/repositories.json";
import Explorer from "../explorer";
export const dynamicParams = false;
export function generateStaticParams() {
  return repos.map(({ slug }) => ({ repo: slug }));
}
export default async function Page({
  params,
}: {
  params: Promise<{ repo: string }>;
}) {
  const { repo } = await params;
  return <Explorer key={repo} slug={repo} />;
}
