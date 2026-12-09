-- Referral cash card tree (additive only).
CREATE TABLE "referral_links" (
    "user_id" BIGINT NOT NULL,
    "parent_id" BIGINT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "referral_links_pkey" PRIMARY KEY ("user_id"),
    CONSTRAINT "referral_links_not_self" CHECK ("user_id" <> "parent_id")
);
CREATE INDEX "referral_links_parent_id_idx" ON "referral_links"("parent_id");

CREATE TABLE "referral_ancestors" (
    "user_id" BIGINT NOT NULL,
    "depth" SMALLINT NOT NULL,
    "ancestor_id" BIGINT NOT NULL,
    CONSTRAINT "referral_ancestors_pkey" PRIMARY KEY ("user_id","depth"),
    CONSTRAINT "referral_ancestors_depth" CHECK ("depth" BETWEEN 1 AND 10),
    CONSTRAINT "referral_ancestors_not_self" CHECK ("user_id" <> "ancestor_id")
);
CREATE INDEX "referral_ancestors_ancestor_id_depth_idx" ON "referral_ancestors"("ancestor_id", "depth");
