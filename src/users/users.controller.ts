import { Controller, Get, Post, Body, Patch, Param, Delete, UseInterceptors, UploadedFile } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { diskStorage } from 'multer';
import { extname } from 'path';
import { UsersService } from './users.service';

@Controller('users')
export class UsersController {
  constructor(private readonly usersService: UsersService) {}

  @Post()
  async create(@Body() createUserDto: any) {
    return this.usersService.create(createUserDto);
  }

  @Get()
  async findAll() {
    return this.usersService.findAll();
  }

  @Get(':id')
  async findOne(@Param('id') id: string) {
    return this.usersService.findOne(+id);
  }

  @Patch(':id')
  async update(@Param('id') id: string, @Body() updateUserDto: any) {
    return this.usersService.update(+id, updateUserDto);
  }

  @Delete(':id')
  async remove(@Param('id') id: string) {
    return this.usersService.remove(+id);
  }

  @Post(':id/equipment')
  async addEquipment(@Param('id') id: string, @Body() data: any) {
    return this.usersService.addEquipment(+id, data);
  }

  @Post(':id/vacations')
  async addVacation(@Param('id') id: string, @Body() data: any) {
    return this.usersService.addVacation(+id, data);
  }

  @Post(':id/documents')
  @UseInterceptors(FileInterceptor('file', {
    storage: diskStorage({
      destination: './uploads',
      filename: (req, file, cb) => {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        cb(null, `${uniqueSuffix}${extname(file.originalname)}`);
      }
    })
  }))
  async addDocument(
    @Param('id') id: string, 
    @Body() body: any, 
    @UploadedFile() file: any
  ) {
    const fileUrl = file ? `/uploads/${file.filename}` : null;
    
    return this.usersService.addDocument(+id, { ...body, fileUrl });
  }

  @Post(':id/acts')
  async addAct(@Param('id') id: string, @Body() data: any) {
    return this.usersService.addAct(+id, data);
  }

  @Post(':id/schedules')
  async addSchedule(@Param('id') id: string, @Body() data: any) {
    return this.usersService.addSchedule(+id, data);
  }

  @Patch(':id/terminate')
  async terminate(@Param('id') id: string, @Body() data: any) {
    return this.usersService.terminate(+id, data);
  }
}