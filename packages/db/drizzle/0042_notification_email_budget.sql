CREATE TABLE "notification_email_reservation" (
  "user_id" text NOT NULL,
  "delivery_key" text NOT NULL,
  "reserved_at" timestamp with time zone NOT NULL,
  CONSTRAINT "notification_email_reservation_user_id_delivery_key_pk" PRIMARY KEY("user_id","delivery_key")
);
--> statement-breakpoint
ALTER TABLE "notification_email_reservation" ADD CONSTRAINT "notification_email_reservation_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;
