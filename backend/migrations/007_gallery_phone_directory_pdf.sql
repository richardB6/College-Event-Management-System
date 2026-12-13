ALTER TABLE STUDENT ADD COLUMN phone TEXT;
CREATE UNIQUE INDEX student_phone_unique ON STUDENT(phone) WHERE phone IS NOT NULL;

CREATE TABLE GALLERY_ALBUM (
    album_id INTEGER PRIMARY KEY AUTOINCREMENT,
    club_id INTEGER NOT NULL REFERENCES CLUB(club_id) ON DELETE CASCADE,
    event_id INTEGER REFERENCES EVENT(event_id) ON DELETE SET NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    cover_image_id INTEGER,
    publication_status TEXT NOT NULL DEFAULT 'published'
        CHECK(publication_status IN ('draft', 'published')),
    created_by INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (created_by) REFERENCES ADMINS(admin_id) ON DELETE SET NULL
);

CREATE TABLE GALLERY_IMAGE (
    image_id INTEGER PRIMARY KEY AUTOINCREMENT,
    album_id INTEGER NOT NULL REFERENCES GALLERY_ALBUM(album_id) ON DELETE CASCADE,
    image_path TEXT NOT NULL,
    thumbnail_path TEXT,
    caption TEXT NOT NULL DEFAULT '',
    display_order INTEGER NOT NULL DEFAULT 0,
    uploaded_by INTEGER NOT NULL,
    uploaded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (uploaded_by) REFERENCES ADMINS(admin_id) ON DELETE SET NULL
);

CREATE INDEX gallery_album_club_published_idx
    ON GALLERY_ALBUM(club_id, publication_status, created_at DESC);
CREATE INDEX gallery_album_event_idx ON GALLERY_ALBUM(event_id, publication_status);
CREATE INDEX gallery_image_album_order_idx
    ON GALLERY_IMAGE(album_id, display_order, image_id);
