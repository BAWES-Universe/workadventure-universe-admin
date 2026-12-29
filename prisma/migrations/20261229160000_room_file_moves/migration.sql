-- A folder of map files that a rename is moving. It says how to bring them back if the rename is undone.
CREATE TABLE "room_file_moves" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "place_id" TEXT NOT NULL,
    "from" TEXT NOT NULL,
    "to" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "room_file_moves_pkey" PRIMARY KEY ("id")
);
