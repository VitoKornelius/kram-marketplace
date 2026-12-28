-- Text attributes now support validated, literal substring filters.
ALTER TABLE "CategoryAttribute" DROP CONSTRAINT "CategoryAttribute_text_filter_check";
