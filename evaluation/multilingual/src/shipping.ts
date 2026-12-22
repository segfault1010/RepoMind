export interface Parcel {
  weightKg: number;
  destination: string;
}

export class Shipping {
  deliveryFee(parcel: Parcel): number {
    return Math.ceil(parcel.weightKg) * 4;
  }
}
