export type FavoriteSort = "recent" | "price_asc" | "price_desc" | "rating_desc";

export type FavoriteItem<Card> = {
  productId: string;
  addedAt: string;
} & (
  | { state: "PUBLIC"; product: Card }
  | { state: "UNAVAILABLE"; product: null }
);

export type FavoriteList<Card> = {
  items: FavoriteItem<Card>[];
  pagination: { page: number; pageSize: 24; total: number; totalPages: number };
  count: number;
  sort: FavoriteSort;
};

export type FavoriteSummary = { count: number; savedProductIds: string[] };
export type FavoriteMutationResult = { productId: string; isFavorite: boolean; count: number };
