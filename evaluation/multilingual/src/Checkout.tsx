import type { Parcel } from "./shipping";

export const Destination = ({ parcel }: { parcel: Parcel }) => (
  <address>{parcel.destination}</address>
);

export default function Checkout({ pending }: { pending: boolean }) {
  return <button disabled={pending}>Place order</button>;
}
