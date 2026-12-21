# Hướng dẫn triển khai Sổ Tay Hán Ngữ (Telegram Mini App + Google Sheets)

Tài liệu này hướng dẫn từng bước để kết nối **Sổ Tay Hán Ngữ** (chạy trên GitHub Pages) thành **Telegram Mini App** cá nhân, lưu dữ liệu chính trên **Google Sheets** qua **Google Apps Script** với đầy đủ lớp bảo mật.

> **Lưu ý bảo mật:** Repo này đang để **Public**. Tuyệt đối **KHÔNG** commit `BOT_TOKEN`, `GEMINI_API_KEY`, `DEEPSEEK_API_KEY`, `ALLOWED_TELEGRAM_ID`, link Google Sheet cá nhân hay Apps Script Web App URL vào GitHub.

---

## 1. Cấu trúc Google Sheet (5 tab)

Tạo (hoặc mở) file Google Sheet cá nhân **Sổ Tay Hán Ngữ - Database** với đúng **5 tab** và dòng tiêu đề hàng 1 sau (để trống từ hàng 2 trở đi):

| Tab | Các cột (hàng 1) |
| --- | --- |
| `words` | `id`, `hanzi`, `pinyin`, `meaning`, `mnemonic`, `example`, `level`, `interval`, `nextReview`, `createdAt`, `updatedAt` |
| `checkins` | `date` |
| `journals` | `id`, `hanzi`, `pinyin`, `note`, `date`, `updatedAt` |
| `writeSrs` | `wordId`, `level`, `interval`, `nextReview`, `mistakes`, `updatedAt` |
| `_meta` | `key`, `value`, `updatedAt` |

### Mẹo thêm / sửa từ trực tiếp trên Google Sheet
- **Thêm từ mới trực tiếp trên Sheet:** Chỉ cần gõ `hanzi`, `pinyin`, `meaning` (có thể bỏ trống `id`, `level`, `interval`, `nextReview`, `createdAt`, `updatedAt`). Khi Mini App đồng bộ, backend sẽ tự cấp `id` (`w_sheet_...`) và điền mặc định.
- **Sửa từ trực tiếp trên Sheet:** Cứ sửa nội dung `hanzi`, `pinyin`, `meaning`, `mnemonic`, `example`, `level` — backend tự phát hiện thay đổi qua `rowHashes` trong `_meta` và cập nhật `updatedAt` để đẩy về app.
- **Không sửa tab `_meta` thủ công** (tab này lưu `revision`, `lastSyncedAt`, `tombstones` để xóa từ đồng bộ giữa nhiều máy không bị "hồi sinh").

---

## 2. Tạo Bot & gắn Mini App trên `@BotFather`

1. Mở Telegram → tìm **`@BotFather`** → gửi `/newbot` để tạo bot mới (hoặc dùng bot hiện có).
2. Lưu lại **`BOT_TOKEN`** (dạng `123456789:AA...`).
3. Cấu hình nút mở Mini App:
   - Gửi `/setmenubutton` → chọn bot của bạn → nhập URL:
     ```text
     https://toitenteo.github.io/so-tay-han-ngu/
     ```
   - Đặt tên nút, ví dụ: `Sổ Tay Hán Ngữ`.
4. *(Tùy chọn)* Gửi `/newapp` nếu bạn muốn tạo short link mở trực tiếp Mini App (`t.me/<ten_bot>/<ten_app>`).

---

## 3. Dán mã nguồn backend vào Google Apps Script

1. Mở file Google Sheet **Sổ Tay Hán Ngữ - Database**.
2. Vào menu **Tiện ích mở rộng (Extensions) → Apps Script**.
3. Xóa code mặc định trong `Code.gs`, dán toàn bộ nội dung file [`apps-script/Code.gs`](./apps-script/Code.gs) vào và bấm **Lưu (Ctrl+S)**.

---

## 4. Cấu hình bí mật trong Script Properties

Trong giao diện Apps Script:
1. Vào **Cài đặt dự án (Project Settings — biểu tượng bánh răng)** → kéo xuống mục **Thuộc tính tập lệnh (Script Properties)** → bấm **Add script property**.
2. Thêm các khóa sau:

| Property | Bắt buộc | Giá trị |
| --- | --- | --- |
| `BOT_TOKEN` | Có | Token bot Telegram lấy từ `@BotFather` |
| `ALLOWED_TELEGRAM_ID` | Có | Telegram User ID của bạn *(mở Mini App → tab **Sao lưu** → bấm **Sao chép ID**)* |
| `MAX_AUTH_AGE_SEC` | Không | Thời hạn `initData` (giây), mặc định `86400` (24 giờ) |
| `GEMINI_API_KEY` | Không | API Key Google Gemini (để dùng tính năng ✨ AI mà không lộ key ở trình duyệt) |
| `GEMINI_MODEL` | Không | Mặc định `gemini-2.0-flash` |
| `DEEPSEEK_API_KEY` | Không | API Key DeepSeek (tùy chọn dự phòng hoặc ưu tiên) |
| `DEEPSEEK_MODEL` | Không | Mặc định `deepseek-chat` |

3. *(Kiểm tra nhanh)* Quay lại tab **Editor**, chọn hàm `testSetupCheck` rồi bấm **Run** (cấp quyền cho Script truy cập Google Sheet của bạn ở lần chạy đầu). Xem **Execution log** xác nhận `tabsReady: true`, `hasBotToken: true`, `hasAllowedTelegramId: true`.

---

## 5. Deploy Web App

1. Trong Apps Script, bấm **Deploy → New deployment**.
2. Chọn loại **Web app**:
   - **Execute as:** `Me`
   - **Who has access:** `Anyone` *(bắt buộc để trình duyệt/WebView Telegram gọi được HTTPS endpoint)*
3. Bấm **Deploy** và sao chép **Web App URL** có dạng:
   ```text
   https://script.google.com/macros/s/.../exec
   ```
4. *Mỗi lần sau nếu sửa `Code.gs`:* vào **Deploy → Manage deployments → biểu tượng bút chì → New version → Deploy** để cập nhật bản chạy (giữ nguyên URL cũ).

### Tại sao để `Who has access: Anyone` vẫn an toàn?
- Endpoint `doGet` chỉ trả JSON trạng thái (`ok: true`, không chứa dữ liệu).
- Mọi request đọc/ghi/AI đều đi qua `doPost` và **bắt buộc vượt qua 3 lớp kiểm tra** trước khi chạm vào Google Sheet hoặc gọi AI:
  1. Xác thực chữ ký **HMAC-SHA256** của `Telegram.WebApp.initData` bằng `BOT_TOKEN` (so sánh constant-time).
  2. Kiểm tra hạn thời gian `auth_date` chống phát lại (replay attack).
  3. Đối chiếu `user.id` khớp chính xác danh sách `ALLOWED_TELEGRAM_ID`.
- Toàn bộ `BOT_TOKEN`, `GEMINI_API_KEY`, `DEEPSEEK_API_KEY` nằm kín trong *Script Properties*, không xuất hiện ở trình duyệt hay GitHub.

---

## 6. Kết nối URL vào Mini App (chỉ cần làm 1 lần)

1. Mở bot trên **Telegram** → nhấn nút mở **Sổ Tay Hán Ngữ**.
2. Sang tab **Sao lưu**:
   - Nếu chưa lấy ID ở Bước 4, bấm **Sao chép ID** và dán vào `ALLOWED_TELEGRAM_ID` trên Apps Script.
   - Dán **Apps Script Web App URL** vào ô tương ứng → bấm **Lưu & Kết nối**.
3. App sẽ tự:
   - Lưu URL vào **`Telegram.WebApp.CloudStorage`** (để mở trên điện thoại hay máy tính đều tự nhận URL, không cần nhập lại).
   - Kiểm tra kết nối (`ping`), cập nhật trạng thái sẵn sàng của Gemini/DeepSeek.
   - Đồng bộ hai chiều với Google Sheet.

---

## 7. Chuyển dữ liệu cũ từ trình duyệt thường (Chrome / Safari)

Vì app đã khóa chỉ mở trong Telegram Mini App, nếu trước đây bạn từng lưu từ vựng trên Chrome/Safari:
1. Mở lại link `https://toitenteo.github.io/so-tay-han-ngu/` bằng chính trình duyệt cũ đó.
2. Trên màn hình khóa sẽ hiện hộp vàng **"Tìm thấy dữ liệu cũ trên trình duyệt này"** → bấm **Tải file .JSON cũ** hoặc **Sao chép JSON cũ**.
3. Mở **Telegram Mini App** → tab **Sao lưu** → dùng **Nhập file .JSON** hoặc **Dán JSON khôi phục** → dữ liệu sẽ được khôi phục và đẩy thẳng lên Google Sheet.

---

## 8. Lưu ý nhỏ trên Telegram WebView
- **Tốc độ:** Mọi thao tác lưu `localStorage` tức thì (0ms) và tự gom thay đổi đẩy ngầm lên Google Sheet sau ~2,5 giây (hoặc khi ẩn/đóng Mini App).
- **Chấm phát âm tự động:** Một số Telegram WebView (đặc biệt trên iOS) hạn chế `SpeechRecognition`; app sẽ tự hiển thị thông báo gọn và giữ nguyên nút **🔊 Nghe giọng mẫu** cùng các chế độ luyện nghe/viết/ghép thẻ/AI.
- **Tải file:** Nếu Telegram WebView chặn nút tải `.JSON`, hãy dùng nút **Sao chép JSON** / **Dán JSON khôi phục** ngay bên cạnh.
