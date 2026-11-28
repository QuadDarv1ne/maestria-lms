import { z } from "zod";

export const coursesListQuerySchema = z.object({
  ids: z.string().max(2000, "Слишком много идентификаторов").optional(),
  category: z.string().optional(),
  search: z.string().max(200, "Поисковый запрос слишком длинный").optional(),
  level: z.enum(["beginner", "intermediate", "advanced"], {
    message: "Некорректный уровень сложности",
  }).optional(),
  freeOnly: z.enum(["true", "false"], {
    message: "Параметр freeOnly должен быть true или false",
  }).optional(),
  page: z.string().regex(/^\d+$/, "Номер страницы должен быть числом").optional(),
  limit: z.string().regex(/^\d+$/, "Лимит должен быть числом").optional(),
  sortBy: z.enum(["popular", "new", "rating", "priceAsc", "priceDesc"], {
    message: "Некорректный параметр сортировки",
  }).optional(),
});
