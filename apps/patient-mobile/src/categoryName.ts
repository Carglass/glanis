import { CATEGORIES, type CategoryId } from "@glanis/domain";

export const categoryName = (c: CategoryId) => CATEGORIES[c].displayName;
