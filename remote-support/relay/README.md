# Máy chủ hỗ trợ từ xa MMO Auto Review

Máy chủ này dùng Node.js 20 trở lên. Trình hỗ trợ Windows chủ động kết nối HTTPS. Bảng quản trị dùng cùng địa chỉ HTTPS và hỗ trợ ghép cặp, xem trạng thái phiên, lấy chẩn đoán đã lọc và yêu cầu mở lại app.

## Cấu hình

Chuẩn bị thư mục riêng ngoài mã nguồn. Chỉ tài khoản vận hành máy chủ cần quyền đọc khóa quản trị, khóa TLS và quyền đọc ghi tệp thiết bị. Dùng chứng chỉ TLS mà máy khách Windows tin cậy và có tên khớp với địa chỉ ghép cặp.

| Biến môi trường | Giá trị |
| --- | --- |
| `MMO_SUPPORT_TLS_CERT` | Tệp PEM của chứng chỉ TLS và chuỗi chứng chỉ nếu có |
| `MMO_SUPPORT_TLS_KEY` | Tệp PEM chứa khóa riêng TLS |
| `MMO_SUPPORT_ADMIN_TOKEN_FILE` | Tệp chứa đúng một khóa quản trị 32 byte ngẫu nhiên mã hóa base64url |
| `MMO_SUPPORT_STATE_FILE` | Đường dẫn đến JSON chứa thiết bị đã ghép cặp. Cha của tệp phải tồn tại và có quyền ghi |
| `MMO_SUPPORT_HOST` | Địa chỉ lắng nghe. Mặc định `127.0.0.1` |
| `MMO_SUPPORT_PORT` | Cổng HTTPS. Mặc định `8443` |

Tạo khóa quản trị trực tiếp trong thư mục riêng bằng lệnh sau. Lệnh từ chối ghi đè tệp đang tồn tại. Trên Windows, đặt quyền thư mục phù hợp trước khi tạo tệp.

```powershell
node -e "require('node:fs').writeFileSync(process.argv[1], require('node:crypto').randomBytes(32).toString('base64url'), { flag: 'wx', mode: 0o600 })" $env:MMO_SUPPORT_ADMIN_TOKEN_FILE
node remote-support/relay/relay.mjs
```

Chạy một tiến trình cho mỗi tệp thiết bị. Bản này dành cho một nhóm hỗ trợ dùng chung khóa quản trị. Nếu triển khai cho nhiều khách hàng, cần kiểm soát truy cập quản trị theo người dùng và cách ly khách hàng trước khi mở quyền. Khi dùng proxy, đặt cả cổng HTTPS nội bộ và địa chỉ công khai tương ứng với chứng chỉ, chuyển tiếp nguyên giá trị `Host` và giữ khóa quản trị trong kho riêng. Máy khách dùng địa chỉ HTTPS công khai, không có đường dẫn.

## Vận hành

1. Mở địa chỉ HTTPS của bảng quản trị, nhập khóa và tạo mã ghép cặp dùng một lần. Mã có hiệu lực 10 phút.
2. Lần đầu, khách nhập địa chỉ HTTPS và mã ghép cặp vào phần **Hỗ trợ từ xa**. Các lần tiếp theo, họ bật phiên với máy chủ đã ghép cặp.
3. Khi thiết bị đang kết nối, chọn lệnh trong bảng quản trị. Một phiên nhận một lệnh tại một thời điểm. Lệnh đang chờ quá một phút hết hiệu lực. Khi bảng báo chưa rõ kết quả, dùng **Lấy trạng thái app** trước khi gửi lại thao tác.
4. Khách có thể dừng phiên từ app hoặc biểu tượng Windows. **Thu hồi ghép cặp** ở bảng quản trị kết thúc phiên phía máy chủ và yêu cầu ghép cặp lại. Chỉ kết quả thành công của lệnh hợp lệ mới kéo dài thời gian chờ thêm hai giờ. Làm mới bảng và vòng kiểm tra của thiết bị không gia hạn.

Thiết bị đã ghép cặp được lưu bằng giá trị băm của khóa. Phiên đang bật, mã ghép cặp chưa dùng, lệnh và kết quả chẩn đoán chỉ nằm trong bộ nhớ máy chủ. Khởi động lại máy chủ làm mất các phiên đang bật, và khách có thể mở lại phiên bằng ghép cặp cũ.

## Kiểm thử

```powershell
node --test remote-support/relay/relay.test.mjs
```

Kiểm thử dùng cổng loopback tạm và đồng hồ điều khiển được để kiểm chứng các mốc hết hạn. Điểm chạy chính thức của máy chủ yêu cầu chứng chỉ và khóa TLS.
